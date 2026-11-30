import { ApiRequestMetrics } from "@tearleads/client-sdk";
import { byCountThenRoute, type RequestCount } from "../reload/requestCounts";

/** One finished request: its route template and when it ran. */
export interface RequestInterval {
  /** Method and route template, such as `POST /documents/{documentId}/sync`. */
  readonly route: string;
  readonly startedAt: number;
  readonly endedAt: number;
}

type Outcome = "succeeded" | "failed" | "cancelled";

/** Records when each request started and finished, and how it ended. */
export function createRequestTimeline(
  now: () => number = () => performance.now(),
) {
  const finished: RequestInterval[] = [];
  let inFlight = 0;
  let failed = 0;
  return {
    begin(route: string): (outcome: Outcome) => void {
      const startedAt = now();
      inFlight += 1;
      let done = false;
      return (outcome) => {
        if (done) return;
        done = true;
        inFlight -= 1;
        if (outcome === "failed") failed += 1;
        finished.push({ route, startedAt, endedAt: now() });
      };
    },
    /** Finished requests, in the order they finished. */
    intervals: (): readonly RequestInterval[] => [...finished],
    inFlight: () => inFlight,
    /** Requests that got an error response or no response. */
    failed: () => failed,
  };
}

export type RequestTimeline = ReturnType<typeof createRequestTimeline>;

type BeginArguments = Parameters<ApiRequestMetrics["begin"]>;
type Finish = ReturnType<ApiRequestMetrics["begin"]>;

/** The SDK's request metrics, also recording each request on a timeline. */
export class TimelineRequestMetrics extends ApiRequestMetrics {
  readonly timeline = createRequestTimeline();

  override begin(...[identity, operation]: BeginArguments): Finish {
    const finish = super.begin(identity, operation);
    const record = this.timeline.begin(`${operation.method} ${operation.path}`);
    return (outcome, serverTiming) => {
      record(outcome);
      finish(outcome, serverTiming);
    };
  }
}

/** Requests that started in `[from, to)`. */
export function startedWithin(
  intervals: readonly RequestInterval[],
  from: number,
  to: number,
): RequestInterval[] {
  return intervals.filter(
    (interval) => interval.startedAt >= from && interval.startedAt < to,
  );
}

/** Request counts per route template, largest first, then by route. */
export function routeCounts(
  intervals: readonly RequestInterval[],
): RequestCount[] {
  const counts = new Map<string, number>();
  for (const { route } of intervals)
    counts.set(route, (counts.get(route) ?? 0) + 1);
  return [...counts]
    .map(([route, count]) => ({ route, count }))
    .sort(byCountThenRoute);
}

/** The most requests in flight at once. */
export function peakInFlight(intervals: readonly RequestInterval[]): number {
  // A request that ends as another starts was not in flight with it.
  const edges = intervals
    .flatMap(({ startedAt, endedAt }) => [
      { at: startedAt, change: 1 },
      { at: endedAt, change: -1 },
    ])
    .sort((a, b) => a.at - b.at || a.change - b.change);
  let current = 0;
  let peak = 0;
  for (const { change } of edges) {
    current += change;
    peak = Math.max(peak, current);
  }
  return peak;
}

/**
 * The most requests that ran one after another, none overlapping the next.
 * Each waits for a full round trip, so against a deployment a pull takes at
 * least this many round trips of wall time, however many requests it sends
 * at once.
 */
export function serialRequests(intervals: readonly RequestInterval[]): number {
  // Taking whichever request finishes first leaves the most room for the rest.
  const byEnd = [...intervals].sort((a, b) => a.endedAt - b.endedAt);
  let chain = 0;
  let lastEnd = Number.NEGATIVE_INFINITY;
  for (const { startedAt, endedAt } of byEnd) {
    if (startedAt < lastEnd) continue;
    chain += 1;
    lastEnd = endedAt;
  }
  return chain;
}
