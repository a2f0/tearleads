import type { HttpOperation } from "@tearleads/validators/operation";
import type { ApiReachabilityProbe } from "./apiReachabilityProbe";
import {
  type ApiRequestDurationSummary,
  DurationSampleWindow,
} from "./durationSampleWindow";
import { parseServerTiming } from "./serverTiming";

export interface ApiRequestCounts {
  readonly total: number;
  readonly inFlight: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly cancelled: number;
}

export interface ApiRequestEndpointCounts extends ApiRequestCounts {
  readonly method: string;
  readonly path: string;
  /** Dispatch until response headers, a connection failure, or cancellation. */
  readonly duration: ApiRequestDurationSummary | null;
  /** The API's Server-Timing `total`; null until a response reports it. */
  readonly serverDuration: ApiRequestDurationSummary | null;
  /** The API's Server-Timing `db`; null until a response reports it. */
  readonly databaseDuration: ApiRequestDurationSummary | null;
}

export interface ApiRequestMetricsSnapshot extends ApiRequestCounts {
  readonly startedAt: string;
  readonly endpoints: readonly ApiRequestEndpointCounts[];
}

export interface ApiRequestInstrumentation {
  readonly metrics: ApiRequestMetrics;
  readonly getIdentity: () => string | null;
  /** The host guarantees that HTTP response bodies stream without native buffering. */
  readonly streamingDownloads?: boolean | undefined;
  /** Deadline for a disposable verification client. Session revocation remains available. */
  readonly verificationDeadline?: AbortSignal | undefined;
  /** Stop command work while allowing authenticated remote logout to finish. */
  readonly requestSignal?: AbortSignal | undefined;

  /** Host-enabled follow-up probe that classifies failed fetches. */
  readonly networkFailureProbe?: ApiReachabilityProbe | null | undefined;
  /**
   * The host's authoritative connectivity reading (a native source where the
   * WebView's `navigator.onLine` is wrong); null defers to `navigator.onLine`.
   */
  readonly isOnline?: (() => boolean | null) | undefined;
}

type Outcome = "succeeded" | "failed" | "cancelled";

interface EndpointDurations {
  readonly duration: DurationSampleWindow;
  readonly serverDuration: DurationSampleWindow;
  readonly databaseDuration: DurationSampleWindow;
}

const emptyCounts: ApiRequestCounts = {
  total: 0,
  inFlight: 0,
  succeeded: 0,
  failed: 0,
  cancelled: 0,
};

type EndpointDurationSummaries = Pick<
  ApiRequestEndpointCounts,
  "duration" | "serverDuration" | "databaseDuration"
>;

const emptyDurations: EndpointDurationSummaries = {
  duration: null,
  serverDuration: null,
  databaseDuration: null,
};

function emptySnapshot(): ApiRequestMetricsSnapshot {
  return { ...emptyCounts, startedAt: new Date().toISOString(), endpoints: [] };
}

function endpointKey(row: { readonly method: string; readonly path: string }) {
  return `${row.method} ${row.path}`;
}

/**
 * In-memory HTTP attempt counts and durations, partitioned by identity at
 * dispatch time. Only operation templates are retained: no URLs, queries,
 * bodies or tokens. Hosts may reuse this store across client lifetimes until a
 * page reload.
 */
export class ApiRequestMetrics {
  private readonly scopes = new Map<string | null, ApiRequestMetricsSnapshot>();
  private readonly durations = new Map<
    string | null,
    Map<string, EndpointDurations>
  >();
  // Resource IDs live only for the duration of an HTTP attempt and never
  // enter the endpoint snapshots used by System Monitor and support reports.
  private readonly activeResources = new Map<string, number>();
  private readonly reportedFailures = new Map<
    string | null,
    Map<string, number>
  >();
  private readonly listeners = new Set<() => void>();
  private readonly generations = new Map<string | null, number>();

  /** `now` must be monotonic; tests inject a fake clock. */
  constructor(private readonly now: () => number = () => performance.now()) {}

  getSnapshot = (identity: string | null): ApiRequestMetricsSnapshot => {
    let snapshot = this.scopes.get(identity);
    if (!snapshot) {
      snapshot = emptySnapshot();
      this.scopes.set(identity, snapshot);
    }
    return snapshot;
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  reset(identity: string | null): void {
    this.generations.set(identity, (this.generations.get(identity) ?? 0) + 1);
    this.scopes.set(identity, emptySnapshot());
    this.durations.delete(identity);
    this.reportedFailures.delete(identity);
    this.notify();
  }

  /**
   * Returns a one-shot recorder bound to `identity`'s current reset generation
   * so a deferred `failure.report()` arriving after `reset(identity)` is
   * dropped, matching `begin()`.
   */
  prepareReportedFailure(
    identity: string | null,
    operation: Pick<HttpOperation, "method" | "path">,
  ): () => void {
    const generation = this.generations.get(identity) ?? 0;
    let recorded = false;
    return () => {
      if (recorded) return;
      recorded = true;
      if ((this.generations.get(identity) ?? 0) !== generation) return;
      this.recordReportedFailure(identity, operation);
    };
  }

  /**
   * Records an unrecovered failure surfaced via `failure.report()` or
   * `reportError()`. Keyed by operation template only: never URLs or IDs.
   * Deliberately omits `notify()` because `getSnapshot()` is unchanged.
   */
  recordReportedFailure(
    identity: string | null,
    operation: Pick<HttpOperation, "method" | "path">,
  ): void {
    let byEndpoint = this.reportedFailures.get(identity);
    if (!byEndpoint) {
      byEndpoint = new Map();
      this.reportedFailures.set(identity, byEndpoint);
    }
    const key = endpointKey(operation);
    byEndpoint.set(key, (byEndpoint.get(key) ?? 0) + 1);
  }

  /** Copy of reported (unrecovered) failure counts by `METHOD /template`. */
  getReportedFailures(identity: string | null): ReadonlyMap<string, number> {
    const byEndpoint = this.reportedFailures.get(identity);
    return byEndpoint ? new Map(byEndpoint) : new Map();
  }

  isResourceInFlight(
    identity: string | null,
    operation: Pick<HttpOperation, "id">,
    resourceId: string | null,
  ): boolean {
    return (
      resourceId !== null &&
      this.activeResources.has(
        JSON.stringify([identity, operation.id, resourceId]),
      )
    );
  }

  beginResource(
    identity: string | null,
    operation: Pick<HttpOperation, "id">,
    resourceId: string,
  ): () => void {
    const key = JSON.stringify([identity, operation.id, resourceId]);
    this.activeResources.set(key, (this.activeResources.get(key) ?? 0) + 1);
    this.notify();
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      const remaining = (this.activeResources.get(key) ?? 1) - 1;
      if (remaining === 0) this.activeResources.delete(key);
      else this.activeResources.set(key, remaining);
      this.notify();
    };
  }

  /**
   * Counts a request and returns what ends it, given the response's
   * `Server-Timing` header when it had one.
   */
  begin(
    identity: string | null,
    operation: Pick<HttpOperation, "method" | "path">,
  ): (outcome: Outcome, serverTimingHeader?: string | null) => void {
    const generation = this.generations.get(identity) ?? 0;
    const startedAt = this.now();
    const previous = this.getSnapshot(identity);
    const existing = previous.endpoints.find(
      (row) => row.method === operation.method && row.path === operation.path,
    );
    let row: ApiRequestEndpointCounts = {
      ...emptyDurations,
      ...(existing ?? emptyCounts),
      method: operation.method,
      path: operation.path,
      total: (existing?.total ?? 0) + 1,
      inFlight: (existing?.inFlight ?? 0) + 1,
    };
    this.update(identity, previous, existing, row, {
      total: previous.total + 1,
      inFlight: previous.inFlight + 1,
    });
    // Reset replaces the scope's endpoints. Capture a generation independently
    // of snapshots, which are replaced for every concurrent request update.
    let completed = false;
    return (outcome, serverTimingHeader) => {
      if (completed) return;
      completed = true;
      if ((this.generations.get(identity) ?? 0) !== generation) return;
      const current = this.getSnapshot(identity);
      const endpoint = current.endpoints.find(
        (candidate) =>
          candidate.method === row.method && candidate.path === row.path,
      );
      if (!endpoint) return;
      row = {
        ...endpoint,
        ...this.recordDurations(
          identity,
          endpoint,
          this.now() - startedAt,
          serverTimingHeader,
        ),
        inFlight: endpoint.inFlight - 1,
        [outcome]: endpoint[outcome] + 1,
      };
      this.update(identity, current, endpoint, row, {
        inFlight: current.inFlight - 1,
        [outcome]: current[outcome] + 1,
      });
    };
  }

  private recordDurations(
    identity: string | null,
    endpoint: ApiRequestEndpointCounts,
    elapsedMs: number,
    serverTimingHeader: string | null | undefined,
  ): EndpointDurationSummaries {
    let byEndpoint = this.durations.get(identity);
    if (!byEndpoint) {
      byEndpoint = new Map();
      this.durations.set(identity, byEndpoint);
    }
    const key = endpointKey(endpoint);
    let windows = byEndpoint.get(key);
    if (!windows) {
      windows = {
        duration: new DurationSampleWindow(),
        serverDuration: new DurationSampleWindow(),
        databaseDuration: new DurationSampleWindow(),
      };
      byEndpoint.set(key, windows);
    }
    windows.duration.record(elapsedMs);
    const serverTiming = parseServerTiming(serverTimingHeader);
    const serverMs = serverTiming?.totalMs;
    if (typeof serverMs === "number") windows.serverDuration.record(serverMs);
    const databaseMs = serverTiming?.databaseMs;
    if (typeof databaseMs === "number") {
      windows.databaseDuration.record(databaseMs);
    }
    return {
      duration: windows.duration.summarize(),
      serverDuration: windows.serverDuration.summarize(),
      databaseDuration: windows.databaseDuration.summarize(),
    };
  }

  private update(
    identity: string | null,
    previous: ApiRequestMetricsSnapshot,
    existing: ApiRequestEndpointCounts | undefined,
    row: ApiRequestEndpointCounts,
    counts: Partial<ApiRequestCounts>,
  ): void {
    const endpoints = existing
      ? previous.endpoints.map((candidate) =>
          candidate === existing ? row : candidate,
        )
      : [...previous.endpoints, row];
    endpoints.sort(
      (left, right) =>
        right.total - left.total ||
        endpointKey(left).localeCompare(endpointKey(right), "en"),
    );
    this.scopes.set(identity, { ...previous, ...counts, endpoints });
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) {
      // Instrumentation must never change a request's outcome.
      try {
        listener();
      } catch {
        /* A broken observer cannot block HTTP. */
      }
    }
  }
}
