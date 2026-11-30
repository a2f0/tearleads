import {
  getOrCreateDomainSyncCoordinator,
  type Tearleads,
} from "@tearleads/client-sdk";
import type { ExportedKeyPackage } from "../inProcess/multiUserDevice";
import { type LocalSqlAttribution, openLocalDatabase } from "../localDatabase";
import type { RequestCount } from "../reload/requestCounts";
import { createSdkHost } from "../sdkHost";
import {
  peakInFlight,
  type RequestInterval,
  type RequestTimeline,
  routeCounts,
  serialRequests,
  startedWithin,
  TimelineRequestMetrics,
} from "./requestTimeline";

const PULL_TIMEOUT_MS = 30 * 60_000;
const POLL_MS = 10;

/** One step of a pull: how long it took and the requests it started. */
export interface PullPhase {
  readonly durationMs: number;
  readonly requests: number;
}

export interface ColdPullOutcome {
  /** Folders the new device holds once the pull is idle. */
  readonly folders: number;
  /** From building the SDK until every sync lane was idle. */
  readonly totalMs: number;
  readonly phases: {
    /** Importing the keys and signing in. */
    readonly signIn: PullPhase;
    /** Reading the memberships and listing the tree, with its folder proofs. */
    readonly list: PullPhase;
    /** Syncing each folder's metadata document until the device is idle. */
    readonly metadata: PullPhase;
  };
  readonly requests: number;
  readonly byRoute: readonly RequestCount[];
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
}: PullTrace): Omit<ColdPullOutcome, "folders" | "localSql"> {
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
    byRoute: routeCounts(intervals),
    peakInFlight: peakInFlight(intervals),
    serialRequests: serialRequests(intervals),
  };
}

async function waitUntil(check: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + PULL_TIMEOUT_MS;
  while (!check()) {
    if (performance.now() >= deadline)
      throw new Error(`Timed out waiting for ${what}.`);
    await Bun.sleep(POLL_MS);
  }
}

/**
 * Fails unless the device holds exactly the account's folders, each with its
 * metadata: a partial tree would be measured as a cheaper pull than it is.
 */
export async function assertWholeTree(input: {
  readonly nodes: ReadonlyArray<{
    readonly metadataReady?: boolean | undefined;
  }>;
  readonly expectedFolders: number;
  readonly listPendingDownloads: () => Promise<
    ReadonlyArray<{
      readonly objectKind: string;
      readonly lastError: string | null;
    }>
  >;
}): Promise<void> {
  const { nodes, expectedFolders } = input;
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
}

/** The device's SDK and the timeline its requests are recorded on. */
interface ColdDevice {
  readonly sdk: Tearleads;
  readonly timeline: RequestTimeline;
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
  const sdk = createSdkHost(input.origin, crypto.randomUUID(), input.client, {
    apiRequestMetrics: metrics,
    identityTrustDomain: input.trustOrigin,
    principalHistoryKeyProvider: async () => historyKey.slice(),
  });
  return { sdk, timeline: metrics.timeline };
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
): Promise<void> {
  for (;;) {
    if (!(await waitForIdle(sdk, PULL_TIMEOUT_MS)))
      throw new Error("The new device's folder pull did not go idle.");
    if (timeline.inFlight() === 0) return;
    await waitUntil(() => timeline.inFlight() === 0, "the pull's requests");
  }
}

/**
 * Signs a new device in to the account over an empty local database and
 * pulls its folder tree as the command line's `loadFolderTree` does: read
 * the memberships, list the folders, then wait until every sync lane is
 * idle. Nothing here lists or downloads documents.
 */
export async function coldPull(
  input: {
    /** Where the device sends its requests: the counting proxy. */
    readonly origin: string;
    /** The API's own origin, which the identity trusts whatever carries it. */
    readonly trustOrigin: string;
    readonly keyPackage: ExportedKeyPackage;
    readonly expectedFolders: number;
  },
  services: ColdPullServices = {},
): Promise<ColdPullOutcome> {
  const openDevice = services.openDevice ?? defaultOpenDevice;
  const waitForIdle = services.waitForIdle ?? defaultWaitForIdle;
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
    if (!(await sdk.session.login()))
      throw new Error("The new device could not sign in.");
    const signedIn = performance.now();
    if (!(await sdk.organizations.memberships.refresh()))
      throw new Error("The new device could not read its memberships.");
    const store = sdk.containerContents.openTree();
    store.updateRuntime(sdk.containerContents.workflowRuntime());
    await waitUntil(() => store.getSnapshot().ready, "the folder tree");
    if (!(await store.refresh()))
      throw new Error("The new device could not list its folders.");
    const listed = performance.now();
    await settle(device, waitForIdle);
    const idle = performance.now();
    if (timeline.failed() > 0)
      throw new Error(`${timeline.failed()} requests of the pull failed.`);
    const { nodes } = store.getSnapshot();
    await assertWholeTree({
      nodes,
      expectedFolders: input.expectedFolders,
      listPendingDownloads: () =>
        sdk.containerContents.documentQueries().listPendingDownloads(),
    });
    attribution = sqlWindow.finish();
    return {
      folders: nodes.length,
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
