import { median } from "../median";
import { byCountThenRoute, type RequestCount } from "../reload/requestCounts";
import type { RefreshMeasurement } from "./measureRefresh";

/** One terminal row per measured refresh. */
export function formatRefresh(measurement: RefreshMeasurement): string {
  return [
    `${measurement.documents} notes in ${measurement.folders} folders`,
    `${measurement.mode} ${measurement.state} #${measurement.sample}`,
    `${measurement.requests} requests`,
    `${measurement.http.responseBytes} response bytes`,
    `settled in ${measurement.settledMs} ms`,
    `${measurement.database.statements} statements`,
    `${measurement.localSql.calls} local statements`,
    measurement.recovered
      ? `${measurement.visibleAfter} notes shown in the peer folder`
      : `${measurement.visibleBefore} then ${measurement.visibleAfter} notes shown in the peer folder, missing some`,
  ].join(", ");
}

interface RefreshSummary {
  readonly documents: number;
  readonly folders: number;
  readonly mode: RefreshMeasurement["mode"];
  readonly state: RefreshMeasurement["state"];
  readonly samples: number;
  readonly medianRequests: number;
  readonly maxRequests: number;
  readonly medianSettledMs: number;
  /** Response body bytes of every request of the refresh, on the wire. */
  readonly medianResponseBytes: number;
  readonly medianStatements: number;
  readonly medianLocalStatements: number;
  /** Whether every sample's peer folder showed every note it should. */
  readonly recovered: boolean;
  /** Each route's largest count across the samples. */
  readonly maxByRoute: readonly RequestCount[];
}

function maxByRoute(group: readonly RefreshMeasurement[]): RequestCount[] {
  const counts = new Map<string, number>();
  for (const { byRoute } of group)
    for (const { route, count } of byRoute)
      counts.set(route, Math.max(count, counts.get(route) ?? 0));
  return [...counts]
    .map(([route, count]) => ({ route, count }))
    .sort(byCountThenRoute);
}

/** Medians per size, mode and state; maxima per route. */
export function summarizeRefreshes(
  measurements: readonly RefreshMeasurement[],
): RefreshSummary[] {
  const groups = new Map<string, RefreshMeasurement[]>();
  for (const measurement of measurements) {
    const key = `${measurement.documents}:${measurement.mode}:${measurement.state}`;
    groups.set(key, [...(groups.get(key) ?? []), measurement]);
  }
  return [...groups.values()].flatMap((group) => {
    const [first] = group;
    if (!first) return [];
    return [
      {
        documents: first.documents,
        folders: first.folders,
        mode: first.mode,
        state: first.state,
        samples: group.length,
        medianRequests: median(group.map((m) => m.requests)),
        maxRequests: Math.max(...group.map((m) => m.requests)),
        medianSettledMs: median(group.map((m) => m.settledMs)),
        medianResponseBytes: median(group.map((m) => m.http.responseBytes)),
        medianStatements: median(group.map((m) => m.database.statements)),
        medianLocalStatements: median(group.map((m) => m.localSql.calls)),
        recovered: group.every((m) => m.recovered),
        maxByRoute: maxByRoute(group),
      },
    ];
  });
}
