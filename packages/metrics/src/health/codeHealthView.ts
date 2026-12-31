/**
 * Renders the Code Health view (the Codebase tab's second view) from
 * `packages/metrics/data/codeHealth.json`: duplication and source-shape
 * ratchets, schema and contract surface, test scale, simplification and
 * state-machine leads, workspace topology, and client footprint.
 */

import type { UnifiedMilestone } from "../milestones";
import { renderCodebaseDualSvg, renderCodebaseSeriesKey } from "../svgCharts";
import { escapeHtml, formatIsoDate, formatNumber } from "../web";
import {
  renderDependencyTable,
  renderDuplicationTable,
  renderFootprintTable,
} from "./codeHealthTables";
import type {
  AnalysisSample,
  CodeHealthDay,
  CodeHealthHistory,
} from "./codeHealthTypes";

interface Series {
  readonly dates: string[];
  readonly primary: number[];
  readonly secondary: number[];
}

/** Dates and values where `pick` has a reading; days before a source existed drop out. */
function seriesOf<T extends { readonly date: string }>(
  entries: readonly T[],
  pick: (entry: T) => readonly [number, number] | number | null,
): Series {
  const series: Series = { dates: [], primary: [], secondary: [] };
  for (const entry of entries) {
    const value = pick(entry);
    if (value === null) continue;
    series.dates.push(entry.date);
    if (typeof value === "number") series.primary.push(value);
    else {
      series.primary.push(value[0]);
      series.secondary.push(value[1]);
    }
  }
  return series;
}

interface ChartSpec<T> {
  readonly id: string;
  readonly title: string;
  readonly note: string;
  readonly unit: string;
  readonly primaryLabel: string;
  readonly secondaryLabel?: string;
  readonly entries: readonly T[];
  readonly pick: (entry: T) => readonly [number, number] | number | null;
}

function renderChart<T extends { readonly date: string }>(
  spec: ChartSpec<T>,
  milestones?: readonly UnifiedMilestone[],
): string {
  const series = seriesOf(spec.entries, spec.pick);
  const key = spec.secondaryLabel
    ? renderCodebaseSeriesKey({
        primaryLabel: spec.primaryLabel,
        secondaryLabel: spec.secondaryLabel,
      })
    : "";
  const body =
    series.dates.length === 0
      ? `<p class="muted">No readings yet.</p>`
      : renderCodebaseDualSvg({
          id: spec.id,
          dates: series.dates,
          primary: series.primary,
          ...(spec.secondaryLabel
            ? {
                secondary: series.secondary,
                secondaryLabel: spec.secondaryLabel,
              }
            : {}),
          primaryLabel: spec.primaryLabel,
          unit: spec.unit,
          ...(milestones ? { milestones } : {}),
        });
  const since = series.dates[0]
    ? ` Since ${formatIsoDate(series.dates[0])}.`
    : "";
  return `<section class="panel"><div class="panel-head"><div><h3>${escapeHtml(spec.title)}</h3><p class="muted">${escapeHtml(`${spec.note}${since}`)}</p></div>${key}</div>${body}</section>`;
}

function card(dim: string, label: string, value: string, sub: string): string {
  return `<article class="kpi-card"><div class="kpi-head"><span class="kpi-dim">${escapeHtml(dim)}</span></div><div class="kpi-label">${escapeHtml(label)}</div><div class="kpi-row"><strong class="kpi-val">${escapeHtml(value)}</strong></div><div class="kpi-sub">${escapeHtml(sub)}</div></article>`;
}

function countOrDash(value: number | null | undefined): string {
  return value === null || value === undefined ? "—" : formatNumber(value);
}

function renderKpis(
  day: CodeHealthDay,
  analysis: AnalysisSample | undefined,
): string {
  const { duplication, sourceShape, schema, tests } = day;
  const { timings } = tests;
  return [
    `<div class="kpi-grid">`,
    card(
      "Duplication",
      "Ratchet total (duplicated lines)",
      countOrDash(duplication?.totalLines),
      duplication
        ? `${formatNumber(duplication.directories)} directories · threshold ${formatNumber(duplication.threshold)}`
        : "no duplication baseline yet",
    ),
    card(
      "Source shape",
      "Over-limit files",
      countOrDash(sourceShape?.overLimitFiles),
      sourceShape
        ? `${formatNumber(sourceShape.suppressions)} suppressions in ${formatNumber(sourceShape.suppressionFiles)} files · ${formatNumber(sourceShape.approvedBarrels)} export * barrels`
        : "no source-shape baseline yet",
    ),
    card(
      "Schema",
      "Postgres / SQLite tables",
      `${countOrDash(schema.postgresTables)} / ${countOrDash(schema.sqliteTables)}`,
      `${countOrDash(schema.postgresIndexes)} Postgres indexes · ${countOrDash(schema.postgresMigrations)} migrations`,
    ),
    card(
      "Contract",
      "OpenAPI response fields",
      countOrDash(schema.openApiResponseFields),
      `${countOrDash(schema.openApiOperations)} operations · ${countOrDash(schema.openApiSchemas)} named schemas`,
    ),
    card(
      "Tests",
      "Bun test cases",
      formatNumber(tests.bunTestCases),
      `${formatNumber(tests.bunTestFiles)} files · ${formatNumber(tests.rustTests)} Rust tests · ${formatNumber(tests.playwrightTests)} Playwright tests`,
    ),
    card(
      "Test time",
      "Committed Bun test time",
      timings ? `${formatNumber(Math.round(timings.totalMs / 1000))} s` : "—",
      timings
        ? `${formatNumber(timings.files)} files · p95 ${formatNumber(timings.p95FileMs)} ms · slowest ${formatNumber(timings.slowestFileMs)} ms`
        : "no committed test timings yet",
    ),
    card(
      "Leads",
      "Simplification / state-machine leads",
      `${countOrDash(analysis?.deslop?.leadFiles)} / ${countOrDash(analysis?.stateMachines?.leadFiles)}`,
      analysis
        ? `files flagged on ${formatIsoDate(analysis.date)}`
        : "not sampled yet",
    ),
    `</div>`,
  ].join("\n");
}

export function codeHealthSummary(history: CodeHealthHistory): string {
  const latest = history.days.at(-1);
  return latest
    ? `${formatNumber(latest.tests.bunTestCases + latest.tests.rustTests + latest.tests.playwrightTests)} tests and ${countOrDash(latest.schema.postgresTables)} Postgres tables as of ${formatIsoDate(latest.date)}`
    : "";
}

function renderDailyCharts(
  days: readonly CodeHealthDay[],
  milestones?: readonly UnifiedMilestone[],
): string[] {
  return [
    renderChart(
      {
        id: "ch-chart-tests",
        title: "Test cases over time",
        note: "Lines that open a test in *.test.ts(x) files and Rust #[test] functions.",
        unit: "tests",
        primaryLabel: "Bun test cases",
        secondaryLabel: "Rust tests",
        entries: days,
        pick: (day) => [day.tests.bunTestCases, day.tests.rustTests] as const,
      },
      milestones,
    ),
    `<div class="two-col-charts">`,
    renderChart(
      {
        id: "ch-chart-postgres",
        title: "Postgres schema",
        note: "Tables and indexes in the newest Drizzle snapshot.",
        unit: "objects",
        primaryLabel: "Indexes",
        secondaryLabel: "Tables",
        entries: days,
        pick: ({ schema }) =>
          schema.postgresTables === null || schema.postgresIndexes === null
            ? null
            : ([schema.postgresIndexes, schema.postgresTables] as const),
      },
      milestones,
    ),
    renderChart(
      {
        id: "ch-chart-openapi",
        title: "OpenAPI response fields",
        note: "Properties across every response schema, with references expanded.",
        unit: "fields",
        primaryLabel: "Response fields",
        entries: days,
        pick: (day) => day.schema.openApiResponseFields,
      },
      milestones,
    ),
    `</div>`,
    `<div class="two-col-charts">`,
    renderChart(
      {
        id: "ch-chart-duplication",
        title: "Duplication ratchet",
        note: "Duplicated lines recorded in scripts/checks/duplicationBaseline.json.",
        unit: "lines",
        primaryLabel: "Duplicated lines",
        entries: days,
        pick: (day) => day.duplication?.totalLines ?? null,
      },
      milestones,
    ),
    renderChart(
      {
        id: "ch-chart-test-time",
        title: "Committed test time",
        note: "Total seconds across committed test-timings.json tables.",
        unit: "s",
        primaryLabel: "Test time",
        entries: days,
        pick: ({ tests }) =>
          tests.timings ? Math.round(tests.timings.totalMs / 1000) : null,
      },
      milestones,
    ),
    `</div>`,
  ];
}

function renderSampledCharts(
  analysis: readonly AnalysisSample[],
  cadence: string,
  milestones?: readonly UnifiedMilestone[],
): string[] {
  const sampled = (what: string) => ({
    entries: analysis,
    note: `${what}, sampled ${cadence}.`,
  });
  return [
    `<div class="two-col-charts">`,
    renderChart(
      {
        ...sampled("Duplicated and parametric-clone lines, tests included"),
        id: "ch-chart-deslop",
        title: "Simplification leads (agent-tool deslop)",
        unit: "lines",
        primaryLabel: "Parametric clone lines",
        secondaryLabel: "Duplicate block lines",
        pick: ({ deslop }) =>
          deslop
            ? ([deslop.parametricLines, deslop.duplicateLines] as const)
            : null,
      },
      milestones,
    ),
    renderChart(
      {
        ...sampled("Files agent-tool state-machines flags"),
        id: "ch-chart-state-machines",
        title: "Implicit state-machine leads",
        unit: "files",
        primaryLabel: "Lead files",
        pick: (sample) => sample.stateMachines?.leadFiles ?? null,
      },
      milestones,
    ),
    `</div>`,
  ];
}

export function renderCodeHealthView(
  history: CodeHealthHistory,
  milestones?: readonly UnifiedMilestone[],
): string {
  const { days, analysis, footprint, sampling } = history;
  const latest = days.at(-1);
  if (!latest) {
    return `<p class="muted">No code health readings recorded yet.</p>`;
  }
  return [
    `<div class="code-health">`,
    renderKpis(latest, analysis.at(-1)),
    ...renderDailyCharts(days, milestones),
    ...renderSampledCharts(analysis, sampling.analysis, milestones),
    renderDuplicationTable(latest),
    renderDependencyTable(analysis, sampling.analysis),
    renderFootprintTable(footprint, sampling.footprint),
    `</div>`,
  ].join("\n");
}
