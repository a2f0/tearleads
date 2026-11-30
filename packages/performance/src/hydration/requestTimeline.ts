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
    /** How many requests have started, finished or not. */
    started: () => finished.length + inFlight,
    inFlight: () => inFlight,
    /** Requests that got an error response or no response. */
    failed: () => failed,
  };
}

export type RequestTimeline = ReturnType<typeof createRequestTimeline>;

const QUIET_POLL_MS = 25;

/**
 * Waits until no request is in flight and none has started for `quietMs`.
 * An SDK's sync lanes can be idle while a request it sent is still out, or
 * while a timer is about to send one.
 */
export async function quiet(
  timeline: Pick<RequestTimeline, "started" | "inFlight">,
  quietMs: number,
  timeoutMs: number,
  clock: {
    now(): number;
    sleep(ms: number): Promise<void>;
  } = { now: () => performance.now(), sleep: (ms) => Bun.sleep(ms) },
): Promise<void> {
  const deadline = clock.now() + timeoutMs;
  let seen = timeline.started();
  let lastActivity = clock.now();
  for (;;) {
    const now = clock.now();
    const started = timeline.started();
    if (started !== seen || timeline.inFlight() > 0) lastActivity = now;
    seen = started;
    if (now - lastActivity >= quietMs) return;
    if (now >= deadline) throw new Error("The requests did not go quiet.");
    await clock.sleep(QUIET_POLL_MS);
  }
}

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

/** A route's requests, and how the pull waited for them. */
export interface RouteWait extends RequestCount {
  /** The most of the route's requests in flight at once. */
  readonly peakInFlight: number;
  /** Wall time with at least one of the route's requests in flight. */
  readonly waitingMs: number;
}

/** Wall time with at least one of the requests in flight. */
export function waitingMs(intervals: readonly RequestInterval[]): number {
  const byStart = [...intervals].sort((a, b) => a.startedAt - b.startedAt);
  let total = 0;
  let coveredUntil = Number.NEGATIVE_INFINITY;
  for (const { startedAt, endedAt } of byStart) {
    if (endedAt <= coveredUntil) continue;
    total += endedAt - Math.max(startedAt, coveredUntil);
    coveredUntil = endedAt;
  }
  return total;
}

/**
 * Each route's request count, the most it had in flight at once and the time
 * the pull had one of them in flight, largest count first, then by route. A
 * route that waits about one round trip for each request is sent in series.
 */
export function routeWaits(intervals: readonly RequestInterval[]): RouteWait[] {
  const byRoute = new Map<string, RequestInterval[]>();
  for (const interval of intervals) {
    const requests = byRoute.get(interval.route);
    if (requests) requests.push(interval);
    else byRoute.set(interval.route, [interval]);
  }
  return [...byRoute]
    .map(([route, requests]) => ({
      route,
      count: requests.length,
      peakInFlight: peakInFlight(requests),
      waitingMs: Math.round(waitingMs(requests)),
    }))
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
