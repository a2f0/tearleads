/**
 * Renders the synchronized Time-Window (`30d` / `90d` / `All`) + Moving Average
 * (`off` / `7d` / `30d`) analytical control toolbar and builds the compact
 * static JSON payload for daily/weekly time-series SVG charts.
 */

import { type ApiSurfaceHistory, resolveApiSurfaceDays } from "./apiSurface";
import { splitEndpoint } from "./apiSurfaceLogic";
import type {
  CiBucketStats,
  CiTimingsSummary,
  CiWorkflowSummary,
  DeliverySummary,
} from "./ciDeliveryTypes";
import type { CodeHealthHistory } from "./codeHealthTypes";
import type { FormalVerificationHistory } from "./formalVerification";

export interface StaticTimeSeriesChartData {
  readonly dates: readonly string[];
  readonly primary: readonly number[];
  readonly secondary?: readonly number[];
  readonly unit: string;
}

export interface TimeSeriesPayloadInput {
  readonly codeHealth?: CodeHealthHistory | undefined;
  readonly apiSurface: ApiSurfaceHistory;
  readonly formal?: FormalVerificationHistory | undefined;
  readonly ciTimings?: CiTimingsSummary | undefined;
  readonly delivery?: DeliverySummary | undefined;
}

/** Synchronized toolbar hidden until client JS enables the explicit state machine. */
export function renderTimeSeriesControls(): string {
  return [
    `<div class="ts-toolbar" id="ts-controls" data-ts-status="static" hidden>`,
    `<div class="ts-group" role="group" aria-label="Time window">`,
    `<span class="ts-label">Window</span>`,
    `<button type="button" class="ts-btn" data-ts-window="30d" aria-pressed="false">30d</button>`,
    `<button type="button" class="ts-btn" data-ts-window="90d" aria-pressed="false">90d</button>`,
    `<button type="button" class="ts-btn" data-ts-window="all" aria-pressed="true">All</button>`,
    `</div>`,
    `<div class="ts-group" role="group" aria-label="Moving average">`,
    `<span class="ts-label">Moving avg</span>`,
    `<button type="button" class="ts-btn" data-ts-ma="off" aria-pressed="true">Off</button>`,
    `<button type="button" class="ts-btn" data-ts-ma="7d" aria-pressed="false">7d MA</button>`,
    `<button type="button" class="ts-btn" data-ts-ma="30d" aria-pressed="false">30d MA</button>`,
    `</div>`,
    `<span class="ts-status" id="ts-status-summary" aria-live="polite">All history · raw series</span>`,
    `<button type="button" class="ts-btn ts-reset" data-ts-reset>Reset</button>`,
    `</div>`,
  ].join("");
}

function collectSeries<T extends { readonly date: string }>(
  entries: readonly T[],
  pick: (entry: T) => readonly [number, number] | number | null,
  unit: string,
): StaticTimeSeriesChartData | null {
  const dates: string[] = [];
  const primary: number[] = [];
  const secondary: number[] = [];
  let hasSecondary = false;
  for (const entry of entries) {
    const val = pick(entry);
    if (val === null) continue;
    dates.push(entry.date);
    if (typeof val === "number") {
      primary.push(val);
    } else {
      hasSecondary = true;
      primary.push(val[0]);
      secondary.push(val[1]);
    }
  }
  if (dates.length === 0) return null;
  return { dates, primary, ...(hasSecondary ? { secondary } : {}), unit };
}

function addIfPresent(
  target: Record<string, StaticTimeSeriesChartData>,
  id: string,
  series: StaticTimeSeriesChartData | null,
): void {
  if (series) target[id] = series;
}

function roundScaled(ms: number | null, divisor: number): number {
  return ms === null ? 0 : Math.round((ms / divisor) * 10) / 10;
}

function addApiSeries(
  charts: Record<string, StaticTimeSeriesChartData>,
  apiSurface: ApiSurfaceHistory,
): void {
  const apiDays = resolveApiSurfaceDays(apiSurface.days);
  if (apiDays.length === 0) return;
  charts["api-chart-endpoints"] = {
    dates: apiDays.map((d) => d.date),
    primary: apiDays.map((d) => d.endpoints),
    secondary: apiDays.map(
      (d) =>
        d.endpointList.filter((ep) => splitEndpoint(ep).method === "GET")
          .length,
    ),
    unit: "endpoints",
  };
}

function addCodeHealthSeries(
  charts: Record<string, StaticTimeSeriesChartData>,
  codeHealth: CodeHealthHistory,
): void {
  const { days } = codeHealth;
  addIfPresent(
    charts,
    "ch-chart-tests",
    collectSeries(
      days,
      (d) => [d.tests.bunTestCases, d.tests.rustTests] as const,
      "tests",
    ),
  );
  addIfPresent(
    charts,
    "ch-chart-postgres",
    collectSeries(
      days,
      (d) =>
        d.schema.postgresTables === null || d.schema.postgresIndexes === null
          ? null
          : ([d.schema.postgresIndexes, d.schema.postgresTables] as const),
      "objects",
    ),
  );
  addIfPresent(
    charts,
    "ch-chart-openapi",
    collectSeries(days, (d) => d.schema.openApiResponseFields, "fields"),
  );
  addIfPresent(
    charts,
    "ch-chart-duplication",
    collectSeries(days, (d) => d.duplication?.totalLines ?? null, "lines"),
  );
  addIfPresent(
    charts,
    "ch-chart-test-time",
    collectSeries(
      days,
      (d) =>
        d.tests.timings ? Math.round(d.tests.timings.totalMs / 1000) : null,
      "s",
    ),
  );
}

function addFormalSeries(
  charts: Record<string, StaticTimeSeriesChartData>,
  formal: FormalVerificationHistory,
): void {
  if (formal.days.length === 0) return;
  const firstFormal = formal.days.findIndex((day) =>
    [
      ...Object.values(day.tla),
      ...Object.values(day.lean),
      ...Object.values(day.rust),
    ].some((v) => v > 0),
  );
  const charted =
    firstFormal === -1 ? formal.days : formal.days.slice(firstFormal);
  charts["formal-chart-tlc"] = {
    dates: charted.map((d) => d.date),
    primary: charted.map((d) => d.tla.modelCheckSeconds),
    secondary: charted.map((d) => d.tla.negativeControlSeconds),
    unit: "s",
  };
}

function ciBucketsOf(wf: CiWorkflowSummary): readonly {
  readonly date: string;
  readonly stats: CiBucketStats;
}[] {
  if (wf.daily.length > 45 && wf.weekly.length >= 2) {
    return wf.weekly.map((w) => ({ date: w.week, stats: w }));
  }
  if (wf.daily.length > 0) {
    return wf.daily.map((d) => ({ date: d.date, stats: d }));
  }
  return wf.weekly.map((w) => ({ date: w.week, stats: w }));
}

function addCiSeries(
  charts: Record<string, StaticTimeSeriesChartData>,
  ciTimings: CiTimingsSummary,
): void {
  const primary =
    ciTimings.workflows.find((wf) => wf.workflow === "ci.yml") ??
    ciTimings.workflows.find((wf) => wf.totals.runs > 0) ??
    ciTimings.workflows[0];
  if (!primary) return;
  const entries = ciBucketsOf(primary);
  const timed = entries.filter((e) => e.stats.wallP50Ms !== null);
  if (timed.length > 0) {
    charts["ci-chart-wall-clock"] = {
      dates: timed.map((e) => e.date),
      primary: timed.map((e) => roundScaled(e.stats.wallP50Ms, 60_000)),
      secondary: timed.map((e) => roundScaled(e.stats.wallP90Ms, 60_000)),
      unit: "min",
    };
    charts["ci-chart-start-lag"] = {
      dates: timed.map((e) => e.date),
      primary: timed.map((e) => roundScaled(e.stats.startLagP50Ms, 1_000)),
      secondary: timed.map((e) => roundScaled(e.stats.startLagP90Ms, 1_000)),
      unit: "s",
    };
  }
  const nonEmpty = entries.filter((e) => e.stats.runs > 0);
  if (nonEmpty.length > 0) {
    charts["ci-chart-reruns"] = {
      dates: nonEmpty.map((e) => e.date),
      primary: nonEmpty.map((e) =>
        e.stats.rerunRate === null
          ? 0
          : Math.round(e.stats.rerunRate * 1000) / 10,
      ),
      secondary: nonEmpty.map((e) => e.stats.flakyPasses),
      unit: "% / runs",
    };
  }
}

function addDeliverySeries(
  charts: Record<string, StaticTimeSeriesChartData>,
  delivery: DeliverySummary,
): void {
  const buckets =
    delivery.weekly.length > 0
      ? delivery.weekly.map((w) => ({ date: w.week, stats: w }))
      : delivery.daily.map((d) => ({ date: d.date, stats: d }));
  if (buckets.length > 0) {
    charts["delivery-chart-prs"] = {
      dates: buckets.map((b) => b.date),
      primary: buckets.map((b) => b.stats.mergedPrs),
      unit: "PRs",
    };
    charts["delivery-chart-lead-time"] = {
      dates: buckets.map((b) => b.date),
      primary: buckets.map((b) =>
        roundScaled(b.stats.medianLeadTimeMs, 60_000),
      ),
      secondary: buckets.map((b) => roundScaled(b.stats.p90LeadTimeMs, 60_000)),
      unit: "min",
    };
  }
  if (delivery.traffic && delivery.traffic.daily.length > 0) {
    const { daily } = delivery.traffic;
    charts["delivery-chart-traffic"] = {
      dates: daily.map((d) => d.date),
      primary: daily.map((d) => d.views),
      secondary: daily.map((d) => d.uniques),
      unit: "visits",
    };
  }
}

/** Build compact chart series map embedded in `#ts-charts-data` for client zooming/MA. */
export function buildTimeSeriesChartsPayload(
  input: TimeSeriesPayloadInput,
): Readonly<Record<string, StaticTimeSeriesChartData>> {
  const charts: Record<string, StaticTimeSeriesChartData> = {};
  addApiSeries(charts, input.apiSurface);
  if (input.codeHealth) addCodeHealthSeries(charts, input.codeHealth);
  if (input.formal) addFormalSeries(charts, input.formal);
  if (input.ciTimings) addCiSeries(charts, input.ciTimings);
  if (input.delivery) addDeliverySeries(charts, input.delivery);
  return charts;
}
