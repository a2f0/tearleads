import type { ApiRequestMetricsSnapshot } from "@tearleads/client-sdk";
import type { OpenedReloadSdk, ReloadOutcome } from "../reload/reloadAccount";
import { byCountThenRoute, type RequestCount } from "../reload/requestCounts";
import { requestTotals } from "../reload/settle";
import type { RefreshMode } from "./options";

/** A running SDK a refresh is measured on, and how to wait for it to go quiet. */
export interface RefreshTarget {
  readonly running: () => OpenedReloadSdk;
  readonly quiet: (started: number) => {
    readonly totals: () => ReturnType<typeof requestTotals>;
    readonly settled: Promise<number>;
  };
  /** The folder another device adds its notes to. */
  readonly peerFolder: () => string;
}

export interface RefreshOutcome extends ReloadOutcome {
  /** Documents the view showed in the peer folder before the refresh. */
  readonly visibleBefore: number;
  /** Documents it showed there once the refresh's requests went quiet. */
  readonly visibleAfter: number;
}

type Endpoints = ApiRequestMetricsSnapshot["endpoints"];

function countsByRoute(endpoints: Endpoints): Map<string, number> {
  const counts = new Map<string, number>();
  for (const endpoint of endpoints) {
    const route = `${endpoint.method} ${endpoint.path}`;
    counts.set(route, (counts.get(route) ?? 0) + endpoint.total);
  }
  return counts;
}

/** Requests per route template made between two snapshots, largest first. */
export function requestCountsSince(
  before: Endpoints,
  after: Endpoints,
): RequestCount[] {
  const earlier = countsByRoute(before);
  return [...countsByRoute(after)]
    .map(([route, count]) => ({
      route,
      count: count - (earlier.get(route) ?? 0),
    }))
    .filter(({ count }) => count > 0)
    .sort(byCountThenRoute);
}

/** Distinct documents the view lists in `containerId`. */
export function visibleDocuments(
  snapshot: {
    readonly documentSummariesByContainerId: ReadonlyMap<
      string,
      ReadonlyArray<{ readonly id: string }>
    >;
  },
  containerId: string,
): number {
  const summaries = snapshot.documentSummariesByContainerId.get(containerId);
  return new Set((summaries ?? []).map((summary) => summary.id)).size;
}

/**
 * Shows the peer folder, as a user looking at it does, and waits for quiet.
 * The view loads a folder's documents only once it is shown or a sweep
 * lists it, so a refresh's recovery is judged on a folder already shown.
 */
export async function showPeerFolder(target: RefreshTarget): Promise<void> {
  const { sdk } = target.running();
  const started = performance.now();
  sdk.deviceFirst.open().view.setActiveContainer(target.peerFolder());
  await target.quiet(started).settled;
}

/**
 * Runs one refresh on the running SDK, as Explorer does, and counts its
 * requests until they go quiet: the reconciler's promise settles before the
 * document reads it woke have finished.
 */
export async function runRefresh(
  target: RefreshTarget,
  mode: RefreshMode,
): Promise<RefreshOutcome> {
  const { sdk, metrics } = target.running();
  const { reconciler, view } = sdk.deviceFirst.open();
  const before = requestTotals(metrics.getSnapshot, [
    null,
    sdk.identity.signingFingerprint,
  ]);
  const folder = target.peerFolder();
  const visibleBefore = visibleDocuments(view.getSnapshot(), folder);
  const started = performance.now();
  await (mode === "rebuild"
    ? reconciler.reconcileNow()
    : reconciler.catchUpNow());
  const { totals, settled } = target.quiet(started);
  const settledMs = await settled;
  const after = totals();
  return {
    settledMs: Math.round(settledMs),
    requests: after.total - before.total,
    byRoute: requestCountsSince(before.endpoints, after.endpoints),
    visibleBefore,
    visibleAfter: visibleDocuments(view.getSnapshot(), folder),
  };
}
