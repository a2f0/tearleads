import {
  getOrCreateDomainSyncCoordinator,
  type Tearleads,
} from "@tearleads/client-sdk";
import type { ExportedKeyPackage } from "../inProcess/multiUserDevice";
import { type LocalSqlAttribution, openLocalDatabase } from "../localDatabase";
import { createSdkHost } from "../sdkHost";
import {
  peakInFlight,
  type RequestInterval,
  type RequestTimeline,
  type RouteWait,
  routeWaits,
  serialRequests,
  startedWithin,
  TimelineRequestMetrics,
  waitingMs,
} from "./requestTimeline";

const PULL_TIMEOUT_MS = 30 * 60_000;
const POLL_MS = 10;
/** More than a pull's requests for each folder or document in series. */
const REQUESTS_PER_ITEM = 4;

/**
 * How long a pull may take: the local allowance, and every request it could
 * send held for `latencyMs` one after another.
 */
export function pullTimeoutMs(
  folders: number,
  latencyMs: number,
  expectedDocuments = 0,
): number {
  return (
    PULL_TIMEOUT_MS +
    (folders + expectedDocuments) * REQUESTS_PER_ITEM * latencyMs
  );
}

/** One step of a pull: how long it took and the requests it started. */
export interface PullPhase {
  readonly durationMs: number;
  readonly requests: number;
}

export interface ColdPullOutcome {
  /** Folders the new device holds once the pull is idle. */
  readonly folders: number;
  /** User notes downloaded when `--documents-per-folder > 0`, else 0. */
  readonly documents: number;
  /** From building the SDK until every sync lane was idle. */
  readonly totalMs: number;
  readonly phases: {
    /** Importing the keys and signing in. */
    readonly signIn: PullPhase;
    /** Reading the memberships and listing the tree, with its folder proofs. */
    readonly list: PullPhase;
    /** Syncing folder metadata (and documents when enabled) until idle. */
    readonly metadata: PullPhase;
  };
  readonly requests: number;
  /**
   * Wall time with at least one request in flight. The rest of `totalMs` is
   * time with nothing in flight: device work that no request overlapped.
   */
  readonly waitingMs: number;
  /** Each route's requests, with how many ran at once and for how long. */
  readonly byRoute: readonly RouteWait[];
  /** The most requests in flight at once. */
  readonly peakInFlight: number;
  /** The most requests that ran one after another, none overlapping. */
  readonly serialRequests: number;
  /** Statements the new device ran against its local SQLite database. */
  readonly localSql: {
    readonly calls: number;
    readonly durationMs: number;
    readonly attribution: LocalSqlAttribution;
  };
}

/** What a pull measured, before it is checked and summed up. */
export interface PullTrace {
  readonly intervals: readonly RequestInterval[];
  /** When the SDK was built, the device signed in, listed, and went idle. */
  readonly marks: {
    readonly started: number;
    readonly signedIn: number;
    readonly listed: number;
    readonly idle: number;
  };
}

/** A phase from `from` to `to`, with the requests started before `until`. */
function phase(
  intervals: readonly RequestInterval[],
  from: number,
  to: number,
  until = to,
): PullPhase {
  return {
    durationMs: Math.round(to - from),
    requests: startedWithin(intervals, from, until).length,
  };
}

/** A pull's phases, request counts and concurrency, from its trace. */
export function summarizePull({
  intervals,
  marks,
}: PullTrace): Omit<ColdPullOutcome, "folders" | "documents" | "localSql"> {
  return {
    totalMs: Math.round(marks.idle - marks.started),
    phases: {
      signIn: phase(intervals, marks.started, marks.signedIn),
      list: phase(intervals, marks.signedIn, marks.listed),
      // A request that starts as the device goes idle belongs to the pull.
      metadata: phase(
        intervals,
        marks.listed,
        marks.idle,
        Number.POSITIVE_INFINITY,
      ),
    },
    requests: intervals.length,
    waitingMs: Math.round(waitingMs(intervals)),
    byRoute: routeWaits(intervals),
    peakInFlight: peakInFlight(intervals),
    serialRequests: serialRequests(intervals),
  };
}

async function waitUntil(
  check: () => boolean,
  what: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!check()) {
    if (performance.now() >= deadline)
      throw new Error(`Timed out waiting for ${what}.`);
    await Bun.sleep(POLL_MS);
  }
}

/**
 * Fails unless the device holds the account's folders (with metadata) and,
 * when requested, every seeded user note downloaded cleanly.
 */
export async function assertWholeTree(input: {
  readonly nodes: ReadonlyArray<{
    readonly metadataReady?: boolean | undefined;
  }>;
  readonly expectedFolders: number;
  readonly expectedDocuments?: number;
  readonly discoveredNotes?: number;
  readonly listPendingDownloads: () => Promise<
    ReadonlyArray<{
      readonly objectKind: string;
      readonly lastError: string | null;
    }>
  >;
}): Promise<void> {
  const { nodes, expectedFolders, expectedDocuments = 0 } = input;
  if (nodes.length !== expectedFolders)
    throw new Error(
      `The new device holds ${nodes.length} folders, not ${expectedFolders}.`,
    );
  const unnamed = nodes.filter((node) => node.metadataReady === false).length;
  if (unnamed > 0)
    throw new Error(`${unnamed} folders have no synced metadata.`);
  const pending = await input.listPendingDownloads();
  const failed = pending.filter(
    (item) => item.objectKind === "container" && item.lastError !== null,
  );
  if (failed.length > 0)
    throw new Error(
      `${failed.length} folders did not load: ${failed[0]?.lastError}`,
    );
  if (expectedDocuments > 0) {
    const notes = input.discoveredNotes ?? 0;
    if (notes !== expectedDocuments)
      throw new Error(
        `The new device discovered ${notes} notes, not ${expectedDocuments}.`,
      );
    const unfinishedDocs = pending.filter(
      (item) => item.objectKind === "document",
    );
    if (unfinishedDocs.length > 0) {
      const detail = unfinishedDocs[0]?.lastError ?? "still queued";
      throw new Error(
        `${unfinishedDocs.length} documents did not finish downloading: ${detail}`,
      );
    }
  }
}

/** The device's SDK and the timeline its requests are recorded on. */
interface ColdDevice {
  readonly sdk: Tearleads;
  readonly timeline: RequestTimeline;
  /** Errors the SDK logged, which the command line refuses a pull over. */
  readonly loggedErrors: () => readonly string[];
}

/** Injected seams for unit testing the pull's checks and failure cleanup. */
export interface ColdPullServices {
  readonly openLocalDatabase?: typeof openLocalDatabase;
  readonly openDevice?: (input: {
    readonly origin: string;
    readonly trustOrigin: string;
    readonly client: Awaited<ReturnType<typeof openLocalDatabase>>["client"];
  }) => ColdDevice;
  readonly waitForIdle?: (
    sdk: Tearleads,
    timeoutMs: number,
  ) => Promise<boolean>;
}

function defaultOpenDevice(input: {
  readonly origin: string;
  readonly trustOrigin: string;
  readonly client: Awaited<ReturnType<typeof openLocalDatabase>>["client"];
}): ColdDevice {
  const metrics = new TimelineRequestMetrics();
  const historyKey = crypto.getRandomValues(new Uint8Array(32));
  const errors: string[] = [];
  const sdk = createSdkHost(input.origin, crypto.randomUUID(), input.client, {
    apiRequestMetrics: metrics,
    identityTrustDomain: input.trustOrigin,
    logger: {
      log: () => undefined,
      logError: (message) =>
        errors.push(message instanceof Error ? message.message : message),
    },
    principalHistoryKeyProvider: async () => historyKey.slice(),
  });
  return { sdk, timeline: metrics.timeline, loggedErrors: () => errors };
}

function defaultWaitForIdle(sdk: Tearleads, timeoutMs: number) {
  return getOrCreateDomainSyncCoordinator(sdk.domainScope).waitForIdle({
    timeoutMs,
  });
}

/**
 * Waits until every sync lane is idle and no request is in flight. A request
 * can outlive the lanes' idle moment, and one that finishes can queue more
 * work, so each is checked again after the other.
 */
async function settle(
  { sdk, timeline }: ColdDevice,
  waitForIdle: NonNullable<ColdPullServices["waitForIdle"]>,
  timeoutMs: number,
): Promise<void> {
  for (;;) {
    if (!(await waitForIdle(sdk, timeoutMs)))
      throw new Error("The new device's folder pull did not go idle.");
    if (timeline.inFlight() === 0) return;
    await waitUntil(
      () => timeline.inFlight() === 0,
      "the pull's requests",
      timeoutMs,
    );
  }
}

function countDiscoveredNotes(
  byContainer: ReadonlyMap<
    string,
    ReadonlyArray<{
      readonly documentId: string | null;
      readonly documentKind?: string;
    }>
  >,
): number {
  const ids = new Set<string>();
  for (const summaries of byContainer.values()) {
    for (const item of summaries) {
      if (item.documentKind === "note" && item.documentId)
        ids.add(item.documentId);
    }
  }
  return ids.size;
}

async function pullStoreAndDocuments(
  sdk: Tearleads,
  expectedDocuments: number,
  timeoutMs: number,
) {
  if (expectedDocuments <= 0) {
    const store = sdk.containerContents.openTree();
    store.updateRuntime(sdk.containerContents.workflowRuntime());
    await waitUntil(
      () => store.getSnapshot().ready,
      "the folder tree",
      timeoutMs,
    );
    if (!(await store.refresh()))
      throw new Error("The new device could not list its folders.");
    return {
      nodes: () => store.getSnapshot().nodes,
      discoveredNotes: () => 0,
    };
  }
  const { containerStore, view } = sdk.deviceFirst.open();
  // Mirror serverEventsBinding: publish connectionAttemptPending first so
  // queued lanes wait on the attempt, then publish the acknowledged generation.
  sdk.events.beginConnectAttempt();
  view.updateRuntime(sdk.containerContents.workflowRuntime());
  sdk.events.setConnected(true);
  view.updateRuntime(sdk.containerContents.workflowRuntime());
  await waitUntil(
    () => containerStore.getSnapshot().ready,
    "the folder tree",
    timeoutMs,
  );
  if (!(await containerStore.refresh()))
    throw new Error("The new device could not list its folders.");
  return {
    nodes: () => containerStore.getSnapshot().nodes,
    discoveredNotes: () =>
      countDiscoveredNotes(view.getSnapshot().documentSummariesByContainerId),
  };
}

/**
 * Signs a new device in over an empty local database and pulls its folder tree
 * (and, when `expectedDocuments > 0`, discovers and downloads its user notes).
 */
export async function coldPull(
  input: {
    /** Where the device sends its requests: the counting proxy. */
    readonly origin: string;
    /** The API's own origin, which the identity trusts whatever carries it. */
    readonly trustOrigin: string;
    readonly keyPackage: ExportedKeyPackage;
    readonly expectedFolders: number;
    readonly expectedDocuments?: number;
    /** How long the pull may take; see `pullTimeoutMs`. */
    readonly timeoutMs?: number;
  },
  services: ColdPullServices = {},
): Promise<ColdPullOutcome> {
  const openDevice = services.openDevice ?? defaultOpenDevice;
  const waitForIdle = services.waitForIdle ?? defaultWaitForIdle;
  const expectedDocuments = input.expectedDocuments ?? 0;
  const timeoutMs = input.timeoutMs ?? PULL_TIMEOUT_MS;
  const local = await (services.openLocalDatabase ?? openLocalDatabase)();
  const sqlWindow = local.captureSqlWindow();
  let attribution: LocalSqlAttribution | undefined;
  let device: ColdDevice | undefined;
  try {
    const started = performance.now();
    device = openDevice({
      origin: input.origin,
      trustOrigin: input.trustOrigin,
      client: local.client,
    });
    const { sdk, timeline } = device;
    await sdk.identity.importKeyPackage(input.keyPackage);
    // When pulling documents, mount device-first before login as the app does
    // so the auth-regained signal schedules idle document backfill.
    if (expectedDocuments > 0) sdk.deviceFirst.open();
    if (!(await sdk.session.login()))
      throw new Error("The new device could not sign in.");
    const signedIn = performance.now();
    if (!(await sdk.organizations.memberships.refresh()))
      throw new Error("The new device could not read its memberships.");
    const pulled = await pullStoreAndDocuments(
      sdk,
      expectedDocuments,
      timeoutMs,
    );
    const listed = performance.now();
    await settle(device, waitForIdle, timeoutMs);
    const idle = performance.now();
    if (timeline.failed() > 0)
      throw new Error(`${timeline.failed()} requests of the pull failed.`);
    const [loggedError, ...others] = device.loggedErrors();
    if (loggedError !== undefined)
      throw new Error(
        `The pull logged ${others.length + 1} errors: ${loggedError}`,
      );
    const nodes = pulled.nodes();
    const documents = pulled.discoveredNotes();
    await assertWholeTree({
      nodes,
      expectedFolders: input.expectedFolders,
      expectedDocuments,
      discoveredNotes: documents,
      listPendingDownloads: () =>
        sdk.containerContents.documentQueries().listPendingDownloads(),
    });
    attribution = sqlWindow.finish();
    return {
      folders: nodes.length,
      documents,
      ...summarizePull({
        intervals: timeline.intervals(),
        marks: { started, signedIn, listed, idle },
      }),
      localSql: {
        calls: local.measurements.calls,
        durationMs: Math.round(local.measurements.durationMs),
        attribution,
      },
    };
  } finally {
    // A failed pull still stops the capture it started.
    if (!attribution) sqlWindow.finish();
    device?.sdk.dispose();
    local.close();
  }
}
