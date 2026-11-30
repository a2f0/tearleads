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
async function assertWholeTree(
  sdk: Tearleads,
  nodes: ReadonlyArray<{ readonly metadataReady?: boolean | undefined }>,
  expectedFolders: number,
): Promise<void> {
  if (nodes.length !== expectedFolders)
    throw new Error(
      `The new device holds ${nodes.length} folders, not ${expectedFolders}.`,
    );
  const unnamed = nodes.filter((node) => node.metadataReady === false).length;
  if (unnamed > 0)
    throw new Error(`${unnamed} folders have no synced metadata.`);
  const pending = await sdk.containerContents
    .documentQueries()
    .listPendingDownloads();
  const failed = pending.filter(
    (item) => item.objectKind === "container" && item.lastError !== null,
  );
  if (failed.length > 0)
    throw new Error(
      `${failed.length} folders did not load: ${failed[0]?.lastError}`,
    );
}

/**
 * Signs a new device in to the account over an empty local database and
 * pulls its folder tree as the command line's `loadFolderTree` does: read
 * the memberships, list the folders, then wait until every sync lane is
 * idle. Nothing here lists or downloads documents.
 */
export async function coldPull(input: {
  /** Where the device sends its requests: the counting proxy. */
  readonly origin: string;
  /** The API's own origin, which the identity trusts whatever carries it. */
  readonly trustOrigin: string;
  readonly keyPackage: ExportedKeyPackage;
  readonly expectedFolders: number;
}): Promise<ColdPullOutcome> {
  const local = await openLocalDatabase();
  const metrics = new TimelineRequestMetrics();
  const historyKey = crypto.getRandomValues(new Uint8Array(32));
  const sqlWindow = local.captureSqlWindow();
  let attribution: LocalSqlAttribution | undefined;
  let sdk: Tearleads | undefined;
  try {
    const started = performance.now();
    sdk = createSdkHost(input.origin, crypto.randomUUID(), local.client, {
      apiRequestMetrics: metrics,
      identityTrustDomain: input.trustOrigin,
      principalHistoryKeyProvider: async () => historyKey.slice(),
    });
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
    const coordinator = getOrCreateDomainSyncCoordinator(sdk.domainScope);
    if (!(await coordinator.waitForIdle({ timeoutMs: PULL_TIMEOUT_MS })))
      throw new Error("The new device's folder pull did not go idle.");
    const idle = performance.now();
    const { timeline } = metrics;
    if (timeline.failed() > 0)
      throw new Error(`${timeline.failed()} requests of the pull failed.`);
    const { nodes } = store.getSnapshot();
    await assertWholeTree(sdk, nodes, input.expectedFolders);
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
    sdk?.dispose();
    local.close();
  }
}
