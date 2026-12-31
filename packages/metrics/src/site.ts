/**
 * Pure static site renderer for metrics.tearleads.com and
 * metrics-staging.tearleads.com.
 */

import { apiSurfaceTabLabel, renderApiSurfaceView } from "./apiSurfaceView";
import { renderAllBadges } from "./badges";
import { buildCheckpointComparePayload } from "./checkpoints/checkpointInspector";
import { buildClientScript } from "./clientScript";
import { buildCodebaseClientPayload, renderCodebaseView } from "./codebaseView";
import {
  ciDeliverySubtitleClause,
  ciDeliveryTabLabel,
  renderCiDeliveryView,
} from "./delivery/ciDeliveryView";
import { renderEpochsView } from "./epochs/epochsView";
import {
  formalSubtitleClause,
  formalTabLabel,
  renderFormalVerificationView,
} from "./formal/formalVerificationView";
import type { CodeHealthHistory } from "./health/codeHealthTypes";
import {
  codeHealthSummary,
  renderCodeHealthView,
} from "./health/codeHealthView";
import {
  buildUnifiedMilestones,
  type MilestoneRegistry,
  type UnifiedMilestone,
} from "./milestones";
import { nightlyProbesSubtitleClause } from "./probes/nightlyProbesView";
import { renderPulseOverview } from "./pulseOverview";
import {
  renderReviewsView,
  reviewsSubtitleClause,
  reviewsTabLabel,
} from "./reviews/reviewsView";
import {
  renderRustCoreView,
  rustCoreSummary,
  rustCoreTabLabel,
} from "./rustCoreView";
import type { MetricsDatasets } from "./staticExportMappers";
import { buildStaticDataExports } from "./staticExports";
import { renderStyles } from "./styles";
import { DARK, FONT_SANS, LIGHT, themeCssVariables } from "./theme";
import {
  buildTimeSeriesChartsPayload,
  renderTimeSeriesControls,
} from "./timeSeriesPayload";
import {
  buildHeaders,
  type DeployEnvironment,
  escapeHtml,
  formatIsoDate,
  formatNumber,
  GITHUB_REPO_URL,
  latestIso,
  PRODUCTION_ORIGIN,
  robotsTxt,
  SITE_NAME,
  scriptJson,
  sitemapXml,
  WEBSITE_ORIGIN,
} from "./web";

const TITLE =
  "Tearleads Metrics · Performance Epochs, Codebase Growth & API Surface";
const DESCRIPTION =
  "Longitudinal performance epoch scorecards, step-delta matrices, daily codebase line counts, and API endpoint counts across Tearleads.";

export interface RenderSiteInput extends MetricsDatasets {
  readonly milestones?: MilestoneRegistry | undefined;
  /** Optional reference ISO timestamp for deterministic collector freshness checks. */
  readonly referenceNowIso?: string | undefined;
  readonly environment: DeployEnvironment;
}

function renderHead(environment: DeployEnvironment, styles: string): string {
  const isProduction = environment === "production";
  const isStaging = environment === "staging";
  const canonicalLines = isProduction
    ? [
        `<link rel="canonical" href="${PRODUCTION_ORIGIN}/">`,
        `<meta property="og:url" content="${PRODUCTION_ORIGIN}/">`,
        `<meta property="og:image" content="${PRODUCTION_ORIGIN}/og-image.png">`,
        `<meta property="og:image:width" content="1200">`,
        `<meta property="og:image:height" content="630">`,
        `<meta property="og:image:alt" content="The Tearleads logo">`,
        '<meta name="twitter:card" content="summary_large_image">',
      ]
    : [];
  const robotsLine = isStaging
    ? ['<meta name="robots" content="noindex, nofollow">']
    : [];
  const structured = isProduction
    ? [
        `<script type="application/ld+json">${scriptJson({
          "@context": "https://schema.org",
          "@type": "WebSite",
          name: SITE_NAME,
          url: `${PRODUCTION_ORIGIN}/`,
          description: DESCRIPTION,
        })}</script>`,
      ]
    : [];

  return [
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(TITLE)}</title>`,
    `<meta name="description" content="${escapeHtml(DESCRIPTION)}">`,
    ...robotsLine,
    ...canonicalLines,
    `<meta name="theme-color" content="${LIGHT.bg}" media="(prefers-color-scheme: light)">`,
    `<meta name="theme-color" content="${DARK.bg}" media="(prefers-color-scheme: dark)">`,
    '<meta property="og:type" content="website">',
    `<meta property="og:site_name" content="${SITE_NAME}">`,
    `<meta property="og:title" content="${escapeHtml(TITLE)}">`,
    `<meta property="og:description" content="${escapeHtml(DESCRIPTION)}">`,
    '<link rel="icon" href="/favicon.ico" sizes="any">',
    '<link rel="icon" href="/favicon.svg" type="image/svg+xml">',
    '<link rel="apple-touch-icon" href="/apple-touch-icon.png">',
    ...structured,
    `<style>\n${styles}\n</style>`,
  ].join("\n");
}

/** "a", "a and b", or "a, b, and c". */
function joinClauses(clauses: readonly string[]): string {
  if (clauses.length <= 2) return clauses.join(" and ");
  return `${clauses.slice(0, -1).join(", ")}, and ${clauses.at(-1)}`;
}

/** The Codebase tab: Lines and Code Health views behind one sub-navigation. */
function renderCodebaseViews(
  linesHtml: string,
  codeHealth: CodeHealthHistory | undefined,
  milestones: readonly UnifiedMilestone[],
): string {
  if (!codeHealth) return linesHtml;
  return [
    `<div class="section-codebase">`,
    `<nav class="scope-bar" aria-label="Codebase views"><label for="view-lines" class="scope-tab"><span>Lines</span><small>source, tests, languages</small></label><label for="view-health" class="scope-tab"><span>Code Health</span><small>ratchets, schema, tests, topology</small></label></nav>`,
    `<div class="view-pane-lines">${linesHtml}</div>`,
    `<div class="view-pane-health">${renderCodeHealthView(codeHealth, milestones)}</div>`,
    `</div>`,
  ].join("\n");
}

function buildSiteSubtitle(input: RenderSiteInput): string {
  const latestEpoch = input.epochs.epochs.at(-1);
  const latestDay = input.codebase.days.at(-1);
  const latestApiDay = input.apiSurface.days.at(-1);
  const latestRustCore = input.rustCore.runs.at(-1);
  const epochClause = [
    `${input.epochs.checkpoints.length} performance checkpoints across ${input.epochs.epochs.length} epochs`,
    latestEpoch
      ? `(${latestEpoch.status === "final" ? "latest" : "active"}: Epoch ${latestEpoch.epoch})`
      : "",
  ]
    .filter(Boolean)
    .join(" ");
  const clauses = [
    epochClause,
    latestRustCore ? rustCoreSummary(latestRustCore) : "",
    latestDay
      ? `${input.codebase.days.length} commit days of codebase lines through ${formatIsoDate(latestDay.date)}`
      : "",
    latestApiDay
      ? `${formatNumber(latestApiDay.endpoints)} API endpoints as of ${formatIsoDate(latestApiDay.date)}`
      : "",
    input.codeHealth ? codeHealthSummary(input.codeHealth) : "",
    input.formal ? formalSubtitleClause(input.formal) : "",
    input.nightlyProbes ? nightlyProbesSubtitleClause(input.nightlyProbes) : "",
    input.ciTimings || input.delivery
      ? ciDeliverySubtitleClause(input.ciTimings, input.delivery)
      : "",
    input.reviews ? reviewsSubtitleClause(input.reviews) : "",
  ].filter(Boolean);
  return `Tracking ${joinClauses(clauses)}.`;
}

function buildOptionalTabs(
  input: RenderSiteInput,
  milestones: readonly UnifiedMilestone[],
): {
  readonly radios: string;
  readonly tabs: string;
  readonly sections: string;
  readonly footerNote: string;
} {
  const items: Array<{
    readonly id: string;
    readonly label: string;
    readonly section: string;
  }> = [];
  if (input.formal) {
    items.push({
      id: "tab-formal",
      label: formalTabLabel(input.formal),
      section: renderFormalVerificationView(input.formal, milestones),
    });
  }
  if (input.ciTimings || input.delivery) {
    items.push({
      id: "tab-ci",
      label: ciDeliveryTabLabel(input.ciTimings, input.delivery),
      section: renderCiDeliveryView(
        input.ciTimings,
        input.delivery,
        milestones,
      ),
    });
  }
  if (input.reviews) {
    items.push({
      id: "tab-reviews",
      label: reviewsTabLabel(input.reviews),
      section: renderReviewsView(input.reviews),
    });
  }
  const notes = [
    input.nightlyProbes ? "nightly hardware probes" : "",
    input.ciTimings ? "CI timings" : "",
    input.delivery ? "delivery" : "",
    input.reviews ? "nightly review" : "",
  ].filter(Boolean);
  return {
    radios: items
      .map(
        (item) =>
          `\n<input type="radio" class="tab-radio" name="primary-tab" id="${item.id}">`,
      )
      .join(""),
    tabs: items
      .map(
        (item) =>
          `\n<label for="${item.id}" class="primary-tab">${escapeHtml(item.label)}</label>`,
      )
      .join(""),
    sections: items.map((item) => `\n${item.section}`).join(""),
    footerNote:
      notes.length > 0
        ? ` Plus external ${joinClauses(notes)} ${notes.length === 1 ? "summary" : "summaries"}.`
        : "",
  };
}

function renderIndexPage(
  input: RenderSiteInput,
  milestones: readonly UnifiedMilestone[],
  referenceIso: string,
): string {
  const epochsRendered = renderEpochsView(input.epochs, input.nightlyProbes);
  const codebaseHtml = renderCodebaseView(input.codebase, {
    wrapSection: !input.codeHealth,
    milestones,
  });
  const styles = renderStyles(epochsRendered.scopes);
  const subtitle = buildSiteSubtitle(input);
  const optionalTabs = buildOptionalTabs(input, milestones);
  const pulseHtml = renderPulseOverview({ ...input, referenceIso });
  const tsChartsPayload = buildTimeSeriesChartsPayload(input);
  const comparePayload = buildCheckpointComparePayload(
    input.epochs.checkpoints,
  );
  const codebaseViewRadios = input.codeHealth
    ? '\n<input type="radio" class="scope-radio view-radio" name="codebase-view" id="view-lines" checked>\n<input type="radio" class="scope-radio view-radio" name="codebase-view" id="view-health">'
    : "";

  return `<!doctype html>
<html lang="en">
<head>
${renderHead(input.environment, styles)}
</head>
<body>
<input type="radio" class="tab-radio" name="primary-tab" id="tab-epochs" checked>
<input type="radio" class="tab-radio" name="primary-tab" id="tab-core">
<input type="radio" class="tab-radio" name="primary-tab" id="tab-codebase">
<input type="radio" class="tab-radio" name="primary-tab" id="tab-api">${optionalTabs.radios}${codebaseViewRadios}
${epochsRendered.radios}
<div class="shell">
<header class="topbar">
<div class="topbar-inner">
<a class="brand" href="/"><span class="brand-dot" aria-hidden="true"></span><span>Tearleads Metrics</span></a>
<nav class="top-links" aria-label="Tearleads links">
<a href="${WEBSITE_ORIGIN}/">tearleads.com</a>
<a href="${GITHUB_REPO_URL}">GitHub</a>
</nav>
</div>
</header>
<main>
<section class="hero">
<h1>Engineering &amp; Performance Metrics</h1>
<p>${escapeHtml(subtitle)}</p>
</section>
${pulseHtml}
<nav class="primary-tabs" aria-label="Metric sections">
<label for="tab-epochs" class="primary-tab">Performance Epochs (${input.epochs.checkpoints.length})</label>
<label for="tab-core" class="primary-tab">${escapeHtml(rustCoreTabLabel(input.rustCore))}</label>
<label for="tab-codebase" class="primary-tab">Codebase (${input.codebase.days.length} days)</label>
<label for="tab-api" class="primary-tab">${escapeHtml(apiSurfaceTabLabel(input.apiSurface))}</label>${optionalTabs.tabs}
</nav>
${renderTimeSeriesControls()}
${epochsRendered.html}
${renderRustCoreView(input.rustCore, input.engineWorker)}
${renderCodebaseViews(codebaseHtml, input.codeHealth, milestones)}
${renderApiSurfaceView(input.apiSurface, milestones)}${optionalTabs.sections}
</main>
<footer>
<span>Built from <code>packages/performance/results/</code>, <code>packages/metrics/data/codebaseLines.json</code>, <code>packages/metrics/data/codeHealth.json</code>, <code>packages/metrics/data/apiSurface.json</code>, <code>packages/metrics/data/formalVerification.json</code>, and <code>packages/metrics/data/milestones.json</code>.${optionalTabs.footerNote}</span>
<span><a href="/data/index.json">/data/index.json</a> · <a href="${WEBSITE_ORIGIN}/">tearleads.com</a> · <a href="${GITHUB_REPO_URL}">github.com/a2f0/tearleads</a></span>
</footer>
</div>
<div class="tooltip" id="tooltip" role="tooltip" hidden></div>
<script type="application/json" id="codebase-data">${scriptJson(buildCodebaseClientPayload(input.codebase))}</script>
<script type="application/json" id="ts-charts-data">${scriptJson(tsChartsPayload)}</script>
<script type="application/json" id="cp-compare-data">${scriptJson(comparePayload)}</script>
<script>
${buildClientScript()}
</script>
</body>
</html>
`;
}

function renderNotFoundPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Page not found · ${SITE_NAME}</title>
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>:root{color-scheme:light dark;${themeCssVariables(LIGHT)}}@media (prefers-color-scheme:dark){:root{${themeCssVariables(DARK)}}}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.55 ${FONT_SANS}}main{max-width:760px;margin:0 auto;padding:48px 20px}a{color:var(--accent)}h1{font-size:24px;font-weight:650}</style>
</head>
<body>
<main>
<h1>Page not found</h1>
<p>There is nothing at this address. Return to <a href="/">Tearleads Metrics</a>.</p>
</main>
</body>
</html>
`;
}

export function renderSite(input: RenderSiteInput): Map<string, string> {
  const isProduction = input.environment === "production";
  const lastMod = latestIso(
    input.epochs.latestRecordedAt,
    input.codebase.generatedAt,
    ...(input.codeHealth ? [input.codeHealth.generatedAt] : []),
    input.apiSurface.generatedAt,
    ...(input.formal ? [input.formal.generatedAt] : []),
    input.rustCore.updatedAt,
    ...(input.engineWorker ? [input.engineWorker.updatedAt] : []),
    ...(input.nightlyProbes ? [input.nightlyProbes.generatedAt] : []),
    ...(input.ciTimings ? [input.ciTimings.generatedAt] : []),
    ...(input.delivery ? [input.delivery.generatedAt] : []),
    ...(input.reviews ? [input.reviews.generatedAt] : []),
  );
  const referenceIso = input.referenceNowIso ?? lastMod;
  const unifiedMilestones = buildUnifiedMilestones({
    curated: input.milestones,
    epochs: input.epochs,
    engineWorker: input.engineWorker,
  });
  const dataExports = buildStaticDataExports({
    ...input,
    generatedAt: lastMod,
    milestones: unifiedMilestones,
  });
  const badges = renderAllBadges(input);

  const files = new Map<string, string>([
    ["index.html", renderIndexPage(input, unifiedMilestones, referenceIso)],
    ["404.html", renderNotFoundPage()],
    ["robots.txt", robotsTxt(isProduction)],
    ["_headers", buildHeaders(input.environment)],
    ...dataExports,
    ...badges,
  ]);
  if (isProduction) {
    files.set("sitemap.xml", sitemapXml(lastMod));
  }
  return files;
}
