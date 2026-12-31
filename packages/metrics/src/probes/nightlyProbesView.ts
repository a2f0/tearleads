/**
 * Pure static HTML + inline SVG renderer for the Automated Nightly Watch
 * (`#nightly-probes`) section inside Performance Epochs on metrics.tearleads.com.
 * Rendered only when `NIGHTLY_PROBES_PATH` is loaded; visually distinguished
 * from manual Performance Epoch checkpoints.
 */

import {
  type KpiTuple,
  renderDataTable,
  renderKpiCard,
  tableRow,
} from "../reviews/reviewsViewParts";
import { escapeHtml, formatIsoDate, formatNumber } from "../web";
import { detectNightlyRegressions } from "./nightlyProbes";
import {
  NIGHTLY_BROWSERS,
  NIGHTLY_LIVE_SITE_URLS,
  NIGHTLY_PROBE_NAMES,
  type NightlyBrowserName,
  type NightlyLiveSiteUrl,
  type NightlyProbeRegression,
  type NightlyProbeRun,
  type NightlyProbesHistory,
  type NightlyWasmArtifactSize,
} from "./nightlyProbesTypes";
import {
  BROWSER_LABELS,
  buildRunSeries,
  formatKb,
  formatMbOrKb,
  formatMs,
  renderNightlySubpanel,
  renderNightlyTrendChart,
  renderProbeSeriesSubpanel,
  revisionLink,
  statusBadge,
} from "./nightlyProbesViewParts";

const ENGINE_WORKER_HEADERS = [
  "Browser",
  "Cold open+migrate",
  "Warm PK",
  "Warm FTS5",
  "Warm CRDT",
  "Write tx",
  "WASM memory",
  "JS heap",
] as const;

const LIVE_SITE_HEADERS = [
  "Site",
  "Ready median",
  "Min – max",
  "Requests",
  "Transferred",
  "Network done",
  "Runs",
] as const;

const HISTORY_HEADERS = [
  "Date",
  "Commit",
  "Status",
  "WASM gzip (crypto / engine)",
  "Chromium cold",
  "Live ready (web / app)",
  "PG tbl / API ops",
  "Canary reqs",
] as const;

export function nightlyProbesSubtitleClause(
  history: NightlyProbesHistory,
): string {
  const latest = history.runs.at(-1);
  if (!latest) return "0 nightly hardware probe runs";
  const regressions = detectNightlyRegressions(history.runs);
  const regNote =
    regressions.length > 0
      ? `${regressions.length} step ${regressions.length === 1 ? "regression" : "regressions"}`
      : latest.status === "ok"
        ? "no step regressions"
        : `latest run ${latest.status}`;
  return `${formatNumber(history.runs.length)} nightly hardware probe ${history.runs.length === 1 ? "run" : "runs"} through ${formatIsoDate(latest.date)} (${regNote})`;
}

function renderAlertsStrip(
  latest: NightlyProbeRun,
  regressions: readonly NightlyProbeRegression[],
): string {
  const failedProbes = NIGHTLY_PROBE_NAMES.filter(
    (name) => latest[name].status === "failed",
  );
  const skippedProbes = NIGHTLY_PROBE_NAMES.filter(
    (name) => latest[name].status === "skipped",
  );
  if (regressions.length === 0) {
    if (failedProbes.length > 0) {
      return `<div class="np-alerts" id="nightly-probes-alerts"><span class="badge badge-bad">Probe failures (${escapeHtml(failedProbes.join(", "))})</span><span class="muted">No step regressions in completed probes; failed probes were not fully evaluated.</span></div>`;
    }
    if (skippedProbes.length > 0) {
      return `<div class="np-alerts" id="nightly-probes-alerts"><span class="badge badge-warn">Partial coverage (${escapeHtml(skippedProbes.join(", "))} skipped)</span><span class="muted">Completed probes are within all step thresholds.</span></div>`;
    }
    return `<div class="np-alerts" id="nightly-probes-alerts"><span class="badge badge-good">No regressions detected</span><span class="muted">Latest run within all WASM size, engine-worker, live-site, inventory, and canary step thresholds.</span></div>`;
  }
  const pills = regressions.map((item) => {
    const cls =
      item.severity === "alert" ? "badge badge-bad" : "badge badge-warn";
    return `<span class="${cls}" data-regression-metric="${escapeHtml(item.metric)}">${escapeHtml(item.label)}: ${escapeHtml(item.detail)}</span>`;
  });
  if (failedProbes.length > 0) {
    pills.push(
      `<span class="badge badge-bad">Failed probes: ${escapeHtml(failedProbes.join(", "))}</span>`,
    );
  }
  return `<div class="np-alerts" id="nightly-probes-alerts">${pills.join("\n")}</div>`;
}

function renderWasmCrateList(
  artifactName: string,
  artifact: NightlyWasmArtifactSize | null,
): string {
  if (!artifact) {
    return `<div><h5><code>${escapeHtml(artifactName)}</code></h5><p class="muted">Not captured on latest run.</p></div>`;
  }
  const rows = artifact.topCrates.map((crate) =>
    tableRow([
      `<code>${escapeHtml(crate.crate)}</code>`,
      `<span class="num">${escapeHtml(formatKb(crate.bytes))}</span>`,
    ]),
  );
  const id = artifactName.includes("engine")
    ? "nightly-probes-wasm-engine-crates"
    : "nightly-probes-wasm-crypto-crates";
  return [
    `<div>`,
    `<div class="core-op-head"><h5><code>${escapeHtml(artifactName)}</code></h5><span class="badge badge-neutral">${escapeHtml(formatKb(artifact.gzipBytes))} gzip · ${escapeHtml(formatKb(artifact.rawBytes))} raw</span></div>`,
    rows.length > 0
      ? renderDataTable(id, ["Top crate", "Code size"], rows)
      : `<p class="muted">No crate attribution recorded.</p>`,
    `</div>`,
  ].join("\n");
}

function renderWasmPanel(
  runs: readonly NightlyProbeRun[],
  latest: NightlyProbeRun,
): string {
  const chart = renderNightlyTrendChart({
    id: "nightly-probes-chart-wasm",
    ...buildRunSeries(
      runs,
      (run) =>
        run.wasmSize.engine === null
          ? null
          : Math.round(run.wasmSize.engine.gzipBytes / 1_000),
      (run) =>
        run.wasmSize.crypto === null
          ? null
          : Math.round(run.wasmSize.crypto.gzipBytes / 1_000),
      "Engine WASM gzip",
      "Crypto WASM gzip",
    ),
    unit: "KB",
    emptyMessage: "No WASM size measurements recorded yet.",
  });
  const crates = `<div class="two-col-charts">\n${renderWasmCrateList("tearleads_wasm_bg.wasm", latest.wasmSize.crypto)}\n${renderWasmCrateList("tearleads_engine_wasm.wasm", latest.wasmSize.engine)}\n</div>`;
  return renderNightlySubpanel(
    "nightly-probes-wasm",
    "WASM Size trend & top crates",
    "Stripped gzip size trend for <code>tearleads_wasm_bg.wasm</code> and <code>tearleads_engine_wasm.wasm</code> with latest top-8 crate attribution.",
    statusBadge(latest.wasmSize.status),
    `${chart}\n${crates}`,
  );
}

function renderEngineWorkerRow(
  latest: NightlyProbeRun,
  name: NightlyBrowserName,
): string {
  const entry = latest.engineWorker.browsers.find((b) => b.browser === name);
  const label = escapeHtml(BROWSER_LABELS[name]);
  if (!entry) return tableRow([label, ...Array<string>(7).fill("—")]);
  const cells = [
    formatMs(entry.coldOpenMigrateMs),
    formatMs(entry.warmPkMs),
    formatMs(entry.warmFtsMs),
    formatMs(entry.warmCrdtMs),
    formatMs(entry.writeTxMs),
    formatMbOrKb(entry.wasmMemoryBytes),
    formatMbOrKb(entry.jsHeapBytes),
  ];
  return tableRow([label, ...cells.map(escapeHtml)]);
}

function renderEngineWorkerPanel(
  runs: readonly NightlyProbeRun[],
  latest: NightlyProbeRun,
): string {
  const coldOf = (run: NightlyProbeRun, browser: NightlyBrowserName) => {
    const ms =
      run.engineWorker.browsers.find((b) => b.browser === browser)
        ?.coldOpenMigrateMs ?? null;
    return ms === null ? null : Math.round(ms);
  };
  const stackPill =
    latest.engineWorker.bundleGzipBytes !== null
      ? `<span class="badge badge-neutral">Stack ${escapeHtml(formatMbOrKb(latest.engineWorker.bundleGzipBytes))} gzip</span>`
      : "";
  const series = buildRunSeries(
    runs,
    (run) => coldOf(run, "chromium"),
    (run) => coldOf(run, "firefox"),
    "Chromium cold open+migrate",
    "Firefox cold open+migrate",
  );
  return renderProbeSeriesSubpanel({
    id: "nightly-probes-engine-worker",
    title: "Engine Worker nightly latency",
    subtitleHtml:
      "Cross-browser cold open+migrate, warm queries, write transactions, and memory from <code>perf:engine-worker</code>.",
    headRight: `<div class="np-head-badges">${stackPill}${statusBadge(latest.engineWorker.status)}</div>`,
    chart: {
      id: "nightly-probes-chart-engine-worker",
      ...series,
      unit: "ms",
      emptyMessage: "No engine-worker latency runs recorded yet.",
    },
    tableId: "nightly-probes-engine-worker-table",
    headers: ENGINE_WORKER_HEADERS,
    rows: NIGHTLY_BROWSERS.map((name) => renderEngineWorkerRow(latest, name)),
  });
}

function renderLiveSiteRow(
  latest: NightlyProbeRun,
  url: NightlyLiveSiteUrl,
): string {
  const site = latest.liveSites.sites.find((s) => s.url === url);
  const link = `<a href="${escapeHtml(url)}">${escapeHtml(url.replace("https://", ""))}</a>`;
  if (!site || site.readyMedianMs === null) {
    return tableRow([link, ...Array<string>(6).fill("—")]);
  }
  const range =
    site.readyMinMs !== null && site.readyMaxMs !== null
      ? `${formatMs(site.readyMinMs)} – ${formatMs(site.readyMaxMs)}`
      : "—";
  return tableRow([
    link,
    escapeHtml(formatMs(site.readyMedianMs)),
    escapeHtml(range),
    site.requests === null ? "—" : escapeHtml(formatNumber(site.requests)),
    escapeHtml(formatMbOrKb(site.transferredBytes)),
    escapeHtml(formatMs(site.networkDoneMs)),
    site.runs === null ? "—" : escapeHtml(formatNumber(site.runs)),
  ]);
}

function renderLiveSitesPanel(
  runs: readonly NightlyProbeRun[],
  latest: NightlyProbeRun,
): string {
  const readyOf = (run: NightlyProbeRun, url: NightlyLiveSiteUrl) => {
    const ms =
      run.liveSites.sites.find((s) => s.url === url)?.readyMedianMs ?? null;
    return ms === null ? null : Math.round(ms);
  };
  const series = buildRunSeries(
    runs,
    (run) => readyOf(run, "https://app.tearleads.com"),
    (run) => readyOf(run, "https://tearleads.com"),
    "app.tearleads.com ready",
    "tearleads.com ready",
  );
  const body = `${renderNightlyTrendChart({
    id: "nightly-probes-chart-live-sites",
    ...series,
    unit: "ms",
    emptyMessage: "No live-site measurements recorded yet.",
  })}\n${renderDataTable(
    "nightly-probes-live-sites-table",
    LIVE_SITE_HEADERS,
    NIGHTLY_LIVE_SITE_URLS.map((url) => renderLiveSiteRow(latest, url)),
  )}`;
  return renderNightlySubpanel(
    "nightly-probes-live-sites",
    "Live Production Site Load",
    "Cold-load median time to ready and transferred payload on <code>tearleads.com</code> and <code>app.tearleads.com</code> (40 ms RTT, 20 Mbps).",
    statusBadge(latest.liveSites.status),
    body,
  );
}

function formatBudgetSummary(inv: NightlyProbeRun["inventory"]): {
  readonly value: string;
  readonly sub: string;
  readonly badge: string;
} {
  const { canaryBudgetsPassing, canaryBudgetViolations } = inv;
  const sub =
    canaryBudgetViolations === null
      ? "Awaiting paired canary run"
      : `${formatNumber(canaryBudgetViolations)} budget violations`;
  if (canaryBudgetsPassing === null) return { value: "—", sub, badge: "" };
  if (canaryBudgetsPassing) {
    return {
      value: "Passing (0 violations)",
      sub,
      badge: '<span class="badge badge-good">passing</span>',
    };
  }
  return {
    value: `Failing (${canaryBudgetViolations ?? "?"} violations)`,
    sub,
    badge: '<span class="badge badge-bad">violation</span>',
  };
}

function buildInventoryKpis(latest: NightlyProbeRun): KpiTuple[] {
  const { inventory: inv, canaries: can } = latest;
  const budget = formatBudgetSummary(inv);
  const statementsText =
    can.totalStatements === null ? "n/a" : formatNumber(can.totalStatements);
  return [
    [
      "Schema & API",
      "Postgres / OpenAPI",
      `${inv.postgresTables ?? "—"} tbl · ${inv.openApiOperations ?? "—"} ops`,
      `${inv.postgresIndexes ?? "—"} Postgres indexes · ${inv.sqliteTables ?? "—"} client SQLite tables`,
      statusBadge(inv.status),
    ],
    [
      "Canary budgets",
      "Static + runtime check",
      budget.value,
      budget.sub,
      budget.badge,
    ],
    [
      "Request canaries",
      "Phases & requests",
      can.totalRequests === null
        ? "—"
        : `${formatNumber(can.totalRequests)} reqs`,
      `${can.passedPhases ?? "—"} passed · ${can.failedPhases ?? "—"} failed · ${statementsText} API SQL`,
      statusBadge(can.status),
    ],
    [
      "Canary payload",
      "Request / response bytes",
      `${formatMbOrKb(can.totalRequestBytes)} / ${formatMbOrKb(can.totalResponseBytes)}`,
      `Wall ${formatMs(can.totalWallMs)}`,
    ],
  ];
}

function renderHistoryRow(run: NightlyProbeRun): string {
  const chromeCold =
    run.engineWorker.browsers.find((b) => b.browser === "chromium")
      ?.coldOpenMigrateMs ?? null;
  const appReady =
    run.liveSites.sites.find((s) => s.url === "https://app.tearleads.com")
      ?.readyMedianMs ?? null;
  const webReady =
    run.liveSites.sites.find((s) => s.url === "https://tearleads.com")
      ?.readyMedianMs ?? null;
  const canaryCell =
    run.canaries.totalRequests === null
      ? statusBadge(run.canaries.status)
      : `${escapeHtml(formatNumber(run.canaries.totalRequests))} (${run.canaries.failedPhases ?? 0} fail)`;
  return tableRow([
    escapeHtml(formatIsoDate(run.date)),
    revisionLink(run.revision),
    statusBadge(run.status),
    `${escapeHtml(formatKb(run.wasmSize.crypto?.gzipBytes ?? null))} / ${escapeHtml(formatKb(run.wasmSize.engine?.gzipBytes ?? null))}`,
    escapeHtml(formatMs(chromeCold)),
    `${escapeHtml(formatMs(webReady))} / ${escapeHtml(formatMs(appReady))}`,
    `${run.inventory.postgresTables ?? "—"} / ${run.inventory.openApiOperations ?? "—"}`,
    canaryCell,
  ]);
}

function renderInventoryAndCanariesPanel(
  runs: readonly NightlyProbeRun[],
  latest: NightlyProbeRun,
): string {
  const body = [
    `<div class="kpi-grid">${buildInventoryKpis(latest).map(renderKpiCard).join("\n")}</div>`,
    renderDataTable(
      "nightly-probes-history",
      HISTORY_HEADERS,
      [...runs].reverse().map(renderHistoryRow),
      true,
    ),
  ].join("\n");
  return renderNightlySubpanel(
    "nightly-probes-inventory",
    "Inventory & Canary Drift Watch",
    "Schema/OpenAPI counts, canary budget ceilings, request/SQL volume, and historical nightly runs.",
    "",
    body,
  );
}

export function renderNightlyProbesSection(
  history: NightlyProbesHistory,
): string {
  const latest = history.runs.at(-1);
  const hwLabel = [
    history.hardware.cpuModel ?? "Fixed hardware",
    `${history.hardware.platform}/${history.hardware.arch}`,
  ].join(" · ");

  if (!latest) {
    return [
      `<section class="panel np-panel" id="nightly-probes" aria-label="Automated Nightly Watch">`,
      `<div class="panel-head"><div><h3>Nightly Performance &amp; Drift Watch</h3><p class="muted" id="nightly-probes-meta">${escapeHtml(hwLabel)} · Generated ${escapeHtml(formatIsoDate(history.generatedAt))}</p></div><div class="np-head-badges"><span class="badge badge-good">Automated Nightly Watch · Fixed Hardware</span><span class="badge badge-neutral">Distinct from Manual Epoch Checkpoints</span></div></div>`,
      `<div class="np-alerts" id="nightly-probes-alerts"><span class="badge badge-neutral">No nightly probe runs recorded yet</span></div>`,
      `</section>`,
    ].join("\n");
  }

  const regressions = detectNightlyRegressions(history.runs);
  const metaParts = [
    hwLabel,
    `${history.runs.length} ${history.runs.length === 1 ? "run" : "runs"}`,
    `latest ${formatIsoDate(latest.date)} (${latest.recordedAt})`,
  ];

  return [
    `<section class="panel np-panel" id="nightly-probes" aria-label="Automated Nightly Watch">`,
    `<div class="panel-head">`,
    `<div><h3>Nightly Performance &amp; Drift Watch</h3><p class="muted" id="nightly-probes-meta">${escapeHtml(metaParts.join(" · "))} · ${revisionLink(latest.revision)}</p></div>`,
    `<div class="np-head-badges"><span class="badge badge-good">Automated Nightly Watch · Fixed Hardware</span><span class="badge badge-neutral">Distinct from Manual Epoch Checkpoints</span>${statusBadge(latest.status)}</div>`,
    `</div>`,
    renderAlertsStrip(latest, regressions),
    renderWasmPanel(history.runs, latest),
    renderEngineWorkerPanel(history.runs, latest),
    renderLiveSitesPanel(history.runs, latest),
    renderInventoryAndCanariesPanel(history.runs, latest),
    `</section>`,
  ].join("\n");
}
