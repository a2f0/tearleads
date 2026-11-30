import { median } from "../median";
import { byCountThenRoute, type RequestCount } from "../reload/requestCounts";
import type { HydrationMeasurement } from "./measureHydration";

/** One terminal row per measured pull. */
export function formatHydration(measurement: HydrationMeasurement): string {
  const { phases } = measurement;
  return [
    `${measurement.folders} folders #${measurement.sample}`,
    `${measurement.requests} requests`,
    `${measurement.serialRequests} in series`,
    `at most ${measurement.peakInFlight} at once`,
    `idle in ${measurement.totalMs} ms (list ${phases.list.durationMs}, metadata ${phases.metadata.durationMs}; ${measurement.waitingMs} waiting on requests)`,
    `${measurement.database.statements} statements`,
    `${measurement.localSql.calls} local statements`,
  ].join(", ");
}

interface HydrationSummary {
  readonly folders: number;
  readonly samples: number;
  readonly medianRequests: number;
  /** The median request count over the folders pulled. */
  readonly requestsPerFolder: number;
  /** The median longest chain of requests sent one after another. */
  readonly medianSerialRequests: number;
  readonly maxPeakInFlight: number;
  readonly medianTotalMs: number;
  readonly medianListMs: number;
  readonly medianMetadataMs: number;
  /** The median wall time with at least one request in flight. */
  readonly medianWaitingMs: number;
  /** Response body bytes of every request of the pull, on the wire. */
  readonly medianResponseBytes: number;
  readonly medianStatements: number;
  readonly medianLocalStatements: number;
  /** Each route's largest count across the samples. */
  readonly maxByRoute: readonly RequestCount[];
}

function maxByRoute(group: readonly HydrationMeasurement[]): RequestCount[] {
  const counts = new Map<string, number>();
  for (const { byRoute } of group)
    for (const { route, count } of byRoute)
      counts.set(route, Math.max(count, counts.get(route) ?? 0));
  return [...counts]
    .map(([route, count]) => ({ route, count }))
    .sort(byCountThenRoute);
}

/** Medians per tree size; maxima per route and of requests in flight. */
export function summarizeHydrations(
  measurements: readonly HydrationMeasurement[],
): HydrationSummary[] {
  const groups = new Map<number, HydrationMeasurement[]>();
  for (const measurement of measurements)
    groups.set(measurement.folders, [
      ...(groups.get(measurement.folders) ?? []),
      measurement,
    ]);
  return [...groups].map(([folders, group]) => {
    const medianRequests = median(group.map((m) => m.requests));
    return {
      folders,
      samples: group.length,
      medianRequests,
      requestsPerFolder: Math.round((medianRequests / folders) * 100) / 100,
      medianSerialRequests: median(group.map((m) => m.serialRequests)),
      maxPeakInFlight: Math.max(...group.map((m) => m.peakInFlight)),
      medianTotalMs: median(group.map((m) => m.totalMs)),
      medianListMs: median(group.map((m) => m.phases.list.durationMs)),
      medianMetadataMs: median(group.map((m) => m.phases.metadata.durationMs)),
      medianWaitingMs: median(group.map((m) => m.waitingMs)),
      medianResponseBytes: median(group.map((m) => m.http.responseBytes)),
      medianStatements: median(group.map((m) => m.database.statements)),
      medianLocalStatements: median(group.map((m) => m.localSql.calls)),
      maxByRoute: maxByRoute(group),
    };
  });
}
