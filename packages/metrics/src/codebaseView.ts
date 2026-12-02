/**
 * Renders the Codebase Lines view sourced from `countLines.ts` / `tokei`
 * historical daily snapshots (`packages/metrics/data/codebaseLines.json`).
 */

import { renderCleanupPasses } from "./cleanupPassesView";
import type { CodebaseLinesHistory } from "./codebaseLines";
import { renderCodebaseDualSvg } from "./svgCharts";
import { escapeHtml, formatIsoDate, formatNumber } from "./web";

interface ModuleRanking {
  readonly name: string;
  readonly sourceCode: number;
  readonly testCode: number;
  readonly sourceFiles: number;
  readonly testFiles: number;
  readonly totalCode: number;
  readonly peakCode: number;
}

function rankModules(history: CodebaseLinesHistory): ModuleRanking[] {
  const latest = history.days.at(-1);
  if (!latest) return [];
  const peaks = new Map<string, number>();
  for (const day of history.days) {
    for (const [key, tuple] of Object.entries(day.modules)) {
      const total = tuple[1] + tuple[3];
      const files = tuple[0] + tuple[2];
      const existing = peaks.get(key) ?? -1;
      if (total > existing || (files > 0 && existing < 0)) {
        peaks.set(key, Math.max(total, 0));
      }
    }
  }
  return [...peaks.entries()]
    .map(([name, peakCode]) => {
      const mod = latest.modules[name];
      const sourceFiles = mod ? mod[0] : 0;
      const sourceCode = mod ? mod[1] : 0;
      const testFiles = mod ? mod[2] : 0;
      const testCode = mod ? mod[3] : 0;
      return {
        name,
        sourceCode,
        testCode,
        sourceFiles,
        testFiles,
        totalCode: sourceCode + testCode,
        peakCode,
      };
    })
    .sort(
      (left, right) =>
        right.totalCode - left.totalCode ||
        right.peakCode - left.peakCode ||
        (left.name < right.name ? -1 : left.name > right.name ? 1 : 0),
    );
}

function renderCodebaseKpis(history: CodebaseLinesHistory): string {
  const first = history.days[0];
  const last = history.days.at(-1);
  if (!first || !last) return "";
  const totalCode = last.source.code + last.test.code;
  const totalFiles = last.source.files + last.test.files;
  const ratio =
    last.source.code === 0
      ? 0
      : Math.round((last.test.code / last.source.code) * 1000) / 10;

  return [
    `<div class="kpi-grid">`,
    `<article class="kpi-card"><div class="kpi-head"><span class="kpi-dim">Source</span></div><div class="kpi-label">Source code lines</div><div class="kpi-row"><strong class="kpi-val" id="cb-kpi-source">${escapeHtml(formatNumber(last.source.code))}</strong></div><div class="kpi-sub">${escapeHtml(formatNumber(last.source.files))} files · from ${escapeHtml(formatNumber(first.source.code))}</div></article>`,
    `<article class="kpi-card"><div class="kpi-head"><span class="kpi-dim">Tests</span></div><div class="kpi-label">Test code lines</div><div class="kpi-row"><strong class="kpi-val" id="cb-kpi-test">${escapeHtml(formatNumber(last.test.code))}</strong></div><div class="kpi-sub">${escapeHtml(formatNumber(last.test.files))} files · from ${escapeHtml(formatNumber(first.test.code))}</div></article>`,
    `<article class="kpi-card"><div class="kpi-head"><span class="kpi-dim">Total</span></div><div class="kpi-label">Total tracked code</div><div class="kpi-row"><strong class="kpi-val" id="cb-kpi-total">${escapeHtml(formatNumber(totalCode))}</strong></div><div class="kpi-sub">${escapeHtml(formatNumber(totalFiles))} files across ${history.days.length} commit days</div></article>`,
    `<article class="kpi-card"><div class="kpi-head"><span class="kpi-dim">Ratio</span></div><div class="kpi-label">Test / source ratio</div><div class="kpi-row"><strong class="kpi-val" id="cb-kpi-ratio">${ratio.toFixed(1)}%</strong></div><div class="kpi-sub">${escapeHtml(formatIsoDate(first.date))} → ${escapeHtml(formatIsoDate(last.date))}</div></article>`,
    `</div>`,
  ].join("\n");
}

function renderModuleFilters(modules: readonly ModuleRanking[]): string {
  const pills = modules
    .map(
      (mod) =>
        `<label class="pill" title="${escapeHtml(`${mod.name}: ${formatNumber(mod.sourceCode)} src, ${formatNumber(mod.testCode)} test`)}"><input type="checkbox" name="mod" value="${escapeHtml(mod.name)}" autocomplete="off" checked><span>${escapeHtml(mod.name.replace(/^packages\//u, ""))}</span><small class="pill-count">${escapeHtml(formatNumber(mod.totalCode))}</small></label>`,
    )
    .join("\n");
  return [
    `<fieldset class="filters" id="mod-filters" hidden>`,
    `<legend>Modules</legend>`,
    `<div class="filter-bar"><span id="mod-summary" aria-live="polite">All ${modules.length} modules</span>`,
    `<button type="button" data-mod-choose="all">All</button>`,
    `<button type="button" data-mod-choose="none">None</button></div>`,
    `<div class="pill-list">${pills}</div>`,
    `</fieldset>`,
  ].join("\n");
}

function renderModuleBreakdown(modules: readonly ModuleRanking[]): string {
  const active = modules.filter((item) => item.totalCode > 0);
  const maxTotal = Math.max(1, ...active.map((item) => item.totalCode));
  const rows = active
    .slice(0, 24)
    .map((mod) => {
      const srcPct = (mod.sourceCode / maxTotal) * 100;
      const testPct = (mod.testCode / maxTotal) * 100;
      const ratio =
        mod.sourceCode === 0
          ? "n/a"
          : `${Math.round((mod.testCode / mod.sourceCode) * 100)}%`;
      const tip = `${mod.name} — Source: ${formatNumber(mod.sourceCode)} lines (${mod.sourceFiles} files), Test: ${formatNumber(mod.testCode)} lines (${mod.testFiles} files), Test/src: ${ratio}`;
      return [
        `<div class="bar-row" data-mod-row="${escapeHtml(mod.name)}" tabindex="0" aria-label="${escapeHtml(tip)}">`,
        `<div class="bar-meta"><code class="bar-name">${escapeHtml(mod.name)}</code><span class="bar-num">${escapeHtml(formatNumber(mod.sourceCode))} src · ${escapeHtml(formatNumber(mod.testCode))} test · ${ratio}</span></div>`,
        `<div class="bar-track bar-stack"><span class="bar-fill" style="width:${srcPct.toFixed(2)}%"></span><span class="bar-fill-test" style="width:${testPct.toFixed(2)}%"></span></div>`,
        `</div>`,
      ].join("");
    })
    .join("\n");
  return `<section class="panel"><div class="panel-head"><div><h3>Per-module code breakdown</h3><p class="muted">Latest snapshot classified with <code>scripts/checks/countLines.ts</code> rules (green = source, slate = tests; Drizzle <code>meta/*_snapshot.json</code> excluded).</p></div></div><div id="cb-module-bars">${rows}</div></section>`;
}

function renderLanguageBreakdown(history: CodebaseLinesHistory): string {
  const latest = history.days.at(-1);
  if (!latest) return "";
  const rows = Object.entries(latest.languages)
    .map(([lang, tuple]) => ({
      lang,
      sourceFiles: tuple[0],
      sourceCode: tuple[1],
      testFiles: tuple[2],
      testCode: tuple[3],
      total: tuple[1] + tuple[3],
    }))
    .filter((row) => row.total > 0)
    .sort((left, right) => right.total - left.total)
    .slice(0, 14)
    .map((row) => {
      const ratio =
        row.sourceCode === 0
          ? "—"
          : `${Math.round((row.testCode / row.sourceCode) * 100)}%`;
      return `<tr><td>${escapeHtml(row.lang)}</td><td class="num">${escapeHtml(formatNumber(row.sourceFiles))}</td><td class="num">${escapeHtml(formatNumber(row.sourceCode))}</td><td class="num">${escapeHtml(formatNumber(row.testFiles))}</td><td class="num">${escapeHtml(formatNumber(row.testCode))}</td><td class="num"><strong>${escapeHtml(formatNumber(row.total))}</strong></td><td class="num">${ratio}</td></tr>`;
    })
    .join("\n");
  return [
    `<section class="panel"><div class="panel-head"><div><h3>Languages (latest snapshot)</h3><p class="muted">Top languages by code lines via <code>tokei</code>.</p></div></div>`,
    `<div class="scroll-box"><table class="data-table"><thead><tr><th>Language</th><th class="num">Src files</th><th class="num">Src code</th><th class="num">Test files</th><th class="num">Test code</th><th class="num">Total code</th><th class="num">Test/src</th></tr></thead><tbody>${rows}</tbody></table></div></section>`,
  ].join("\n");
}

export function buildCodebaseClientPayload(history: CodebaseLinesHistory): {
  readonly modules: readonly string[];
  readonly days: readonly {
    readonly date: string;
    readonly modules: Readonly<
      Record<string, readonly [number, number, number, number]>
    >;
  }[];
} {
  const modules = rankModules(history).map((item) => item.name);
  return {
    modules,
    days: history.days.map((day) => ({
      date: day.date,
      modules: Object.fromEntries(
        Object.entries(day.modules).filter(
          ([, tuple]) => tuple[0] + tuple[1] + tuple[2] + tuple[3] > 0,
        ),
      ),
    })),
  };
}

export function renderCodebaseView(history: CodebaseLinesHistory): string {
  const dates = history.days.map((day) => day.date);
  const sourceCode = history.days.map((day) => day.source.code);
  const testCode = history.days.map((day) => day.test.code);
  const ratios = history.days.map((day) =>
    day.source.code === 0
      ? 0
      : Math.round((day.test.code / day.source.code) * 1000) / 10,
  );
  const sourceFiles = history.days.map((day) => day.source.files);
  const testFiles = history.days.map((day) => day.test.files);
  const modules = rankModules(history);

  const locChart = renderCodebaseDualSvg({
    id: "cb-chart-loc",
    dates,
    primary: sourceCode,
    secondary: testCode,
    primaryLabel: "Source code",
    secondaryLabel: "Test code",
    unit: "lines",
  });
  const ratioChart = renderCodebaseDualSvg({
    id: "cb-chart-ratio",
    dates,
    primary: ratios,
    primaryLabel: "Test / source ratio",
    unit: "%",
  });
  const filesChart = renderCodebaseDualSvg({
    id: "cb-chart-files",
    dates,
    primary: sourceFiles,
    secondary: testFiles,
    primaryLabel: "Source files",
    secondaryLabel: "Test files",
    unit: "files",
  });

  const latestGenerated = history.days.at(-1)?.generated;
  const generatedNote =
    latestGenerated && latestGenerated.code > 0
      ? ` Drizzle snapshots excluded; ${formatNumber(latestGenerated.code)} lines (${formatNumber(latestGenerated.files)} files) of generated/data JSON tracked outside source.`
      : " Drizzle snapshots excluded.";

  return [
    `<div class="section-codebase">`,
    renderCodebaseKpis(history),
    renderModuleFilters(modules),
    `<section class="panel"><div class="panel-head"><div><h3>Source vs. test code over time</h3><p class="muted">Solid green = hand-authored source code lines · Dashed slate = test code lines. Toggle modules above to filter.${escapeHtml(generatedNote)}</p></div></div>${locChart}</section>`,
    renderCleanupPasses(history.cleanupPasses),
    `<div class="two-col-charts">`,
    `<section class="panel"><div class="panel-head"><div><h3>Test / source ratio (%)</h3></div></div>${ratioChart}</section>`,
    `<section class="panel"><div class="panel-head"><div><h3>Tracked files over time</h3><p class="muted">Solid green = source files · Dashed slate = test files.</p></div></div>${filesChart}</section>`,
    `</div>`,
    renderModuleBreakdown(modules),
    renderLanguageBreakdown(history),
    `</div>`,
  ].join("\n");
}
