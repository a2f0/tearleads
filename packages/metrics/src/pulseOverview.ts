/**
 * Executive Pulse Overview strip (`#pulse-overview`) rendered right below the
 * hero header on metrics.tearleads.com. Summarizes every loaded domain with a
 * headline KPI, 30-day inline SVG sparkline, delta badge, freshness timestamp,
 * and stale-collector warning pill (>48h lag behind the build reference).
 */

import type { ApiSurfaceHistory } from "./apiSurface";
import type { CiTimingsSummary, DeliverySummary } from "./ciDeliveryTypes";
import type { CodebaseLinesHistory } from "./codebaseLines";
import type { CodeHealthHistory } from "./codeHealthTypes";
import type { EngineWorkerLedger } from "./engineWorker";
import { latestEngineWasmAsset } from "./engineWorkerView";
import { METRIC_SPECS } from "./epochDescriptors";
import { type EpochLedger, summarizeMetricSpan } from "./epochs";
import type { FormalVerificationHistory } from "./formalVerification";
import type { ReviewsSummary } from "./reviewsTypes";
import { formatSpan } from "./reviewsViewParts";
import type { RustCoreBenchmarkLedger } from "./rustCore";
import type { MetricsDatasets } from "./staticExportMappers";
import { renderSparklineSvg } from "./svgCharts";
import { filterDatesByWindow, sliceSeries } from "./timeSeriesLogic";
import {
  escapeHtml,
  formatIsoDate,
  formatMetricValue,
  formatNumber,
  formatSignedPercent,
} from "./web";

const STALE_LAG_HOURS = 48;

export interface FreshnessStatus {
  readonly timestampIso: string;
  readonly lagHours: number;
  readonly stale: boolean;
  readonly label: string;
}

/**
 * Pure deterministic collector freshness assessment relative to `referenceIso`.
 * Flags a warning when the collector's timestamp lags more than `staleHours`.
 */
export function assessCollectorFreshness(
  timestampIso: string,
  referenceIso: string,
  staleHours = STALE_LAG_HOURS,
  enforceStale = true,
): FreshnessStatus {
  const tsMs = Date.parse(timestampIso);
  const refMs = Date.parse(referenceIso);
  const lagHours =
    Number.isFinite(tsMs) && Number.isFinite(refMs)
      ? Math.max(0, (refMs - tsMs) / 3_600_000)
      : 0;
  const stale = enforceStale && lagHours > staleHours;
  const lagDays = Math.floor(lagHours / 24);
  const label = stale
    ? `stale · ${lagDays >= 2 ? `${lagDays}d` : `${Math.round(lagHours)}h`} lag`
    : formatIsoDate(timestampIso);
  return { timestampIso, lagHours, stale, label };
}

type PulseTone = "improved" | "regressed" | "neutral";

interface PulseCardSpec {
  readonly domain: string;
  readonly hash: string;
  readonly title: string;
  readonly value: string;
  readonly sub: string;
  readonly sparkValues: readonly (number | null)[];
  readonly deltaText: string;
  readonly deltaTone: PulseTone;
  readonly freshness: FreshnessStatus;
}

function makePulseCard(
  domain: string,
  title: string,
  value: string,
  sub: string,
  sparkValues: readonly (number | null)[],
  deltaText: string,
  deltaTone: PulseTone,
  freshness: FreshnessStatus,
): PulseCardSpec {
  return {
    domain,
    hash: `#${domain}`,
    title,
    value,
    sub,
    sparkValues,
    deltaText,
    deltaTone,
    freshness,
  };
}

function windowDelta(
  dates: readonly string[],
  values: readonly number[],
  lowerIsBetter = false,
): {
  readonly spark: readonly number[];
  readonly deltaText: string;
  readonly deltaTone: PulseTone;
} {
  if (dates.length === 0 || values.length === 0) {
    return { spark: [], deltaText: "—", deltaTone: "neutral" };
  }
  const { startIndex, endIndex } = filterDatesByWindow(dates, "30d");
  const spark = sliceSeries(values, startIndex, endIndex);
  const first = spark[0];
  const last = spark.at(-1);
  if (first === undefined || last === undefined || spark.length < 2) {
    return { spark, deltaText: "±0%", deltaTone: "neutral" };
  }
  const pct =
    first === 0 ? (last === 0 ? 0 : 100) : ((last - first) / first) * 100;
  if (Math.abs(pct) < 0.05) {
    return { spark, deltaText: "±0%", deltaTone: "neutral" };
  }
  const good = lowerIsBetter ? pct < 0 : pct > 0;
  return {
    spark,
    deltaText: formatSignedPercent(pct),
    deltaTone: good ? "improved" : "regressed",
  };
}

function formatMiBCompact(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function buildEpochsCard(
  epochs: EpochLedger,
  referenceIso: string,
): PulseCardSpec | null {
  const latestEpoch = epochs.epochs.at(-1);
  const headline = METRIC_SPECS.find((s) => s.headline);
  if (!latestEpoch || !headline) return null;
  const span = summarizeMetricSpan(headline, latestEpoch.checkpoints);
  const pctText =
    span.delta.pct !== undefined
      ? formatSignedPercent(span.delta.pct)
      : "baseline";
  const tone: PulseTone =
    span.delta.verdict === "improved"
      ? "improved"
      : span.delta.verdict === "regressed"
        ? "regressed"
        : "neutral";
  return makePulseCard(
    "epochs",
    "Performance Epochs",
    span.last
      ? formatMetricValue(span.last.value, headline.unit)
      : `${epochs.checkpoints.length} ckpts`,
    `E${latestEpoch.epoch} ${headline.shortLabel} · ${epochs.checkpoints.length} checkpoints`,
    span.points,
    pctText,
    tone,
    assessCollectorFreshness(
      epochs.latestRecordedAt,
      referenceIso,
      STALE_LAG_HOURS,
      false,
    ),
  );
}

function buildEngineCoreCard(
  engineWorker: EngineWorkerLedger,
  engineGzipBytes: number,
  speedup: number | undefined,
  referenceIso: string,
): PulseCardSpec {
  const gzipSeries = engineWorker.checkpoints
    .map(
      (cp) =>
        cp.assets.find((a) => a.label === "tearleads_engine_wasm.wasm")
          ?.gzipBytes ?? null,
    )
    .filter((v): v is number => v !== null);
  const first = gzipSeries[0];
  const last = gzipSeries.at(-1);
  const pct =
    first && last && gzipSeries.length >= 2
      ? ((last - first) / first) * 100
      : 0;
  const deltaTone: PulseTone =
    Math.abs(pct) < 0.05 ? "neutral" : pct < 0 ? "improved" : "regressed";
  return makePulseCard(
    "core",
    "Rust / WASM Core",
    formatMiBCompact(engineGzipBytes),
    speedup !== undefined
      ? `engine WASM gzip · ${speedup.toFixed(2)}× crypto speedup`
      : "engine WASM gzip",
    gzipSeries,
    Math.abs(pct) < 0.05 ? "±0%" : formatSignedPercent(pct),
    deltaTone,
    assessCollectorFreshness(
      engineWorker.updatedAt,
      referenceIso,
      STALE_LAG_HOURS,
      false,
    ),
  );
}

function buildCoreCard(
  rustCore: RustCoreBenchmarkLedger,
  engineWorker: EngineWorkerLedger | undefined,
  referenceIso: string,
): PulseCardSpec | null {
  const latestCore = rustCore.runs.at(-1);
  const engineAsset = engineWorker ? latestEngineWasmAsset(engineWorker) : null;
  if (engineWorker && engineAsset) {
    return buildEngineCoreCard(
      engineWorker,
      engineAsset.gzipBytes,
      latestCore?.geoMeanSpeedup,
      referenceIso,
    );
  }
  if (!latestCore) return null;
  return makePulseCard(
    "core",
    "Rust / WASM Core",
    `${latestCore.geoMeanSpeedup.toFixed(2)}×`,
    `core WASM ${(latestCore.wasm.gzipBytes / 1024).toFixed(1)} KB gzip`,
    rustCore.runs.map((r) => r.geoMeanSpeedup),
    `${rustCore.runs.length} runs`,
    "neutral",
    assessCollectorFreshness(
      rustCore.updatedAt,
      referenceIso,
      STALE_LAG_HOURS,
      false,
    ),
  );
}

interface CollectorCardInput {
  readonly domain: string;
  readonly title: string;
  readonly value: string;
  readonly sub: string;
  readonly dates: readonly string[];
  readonly values: readonly number[];
  readonly generatedAt: string;
  readonly referenceIso: string;
  readonly toneMode: "neutral" | "higher-good" | "lower-good";
}

function buildCollectorCard(input: CollectorCardInput): PulseCardSpec {
  const trend = windowDelta(
    input.dates,
    input.values,
    input.toneMode === "lower-good",
  );
  const tone: PulseTone =
    input.toneMode === "neutral" ? "neutral" : trend.deltaTone;
  return makePulseCard(
    input.domain,
    input.title,
    input.value,
    input.sub,
    trend.spark,
    `${trend.deltaText} 30d`,
    tone,
    assessCollectorFreshness(input.generatedAt, input.referenceIso),
  );
}

function buildCodebaseCard(
  codebase: CodebaseLinesHistory,
  referenceIso: string,
): PulseCardSpec | null {
  const latest = codebase.days.at(-1);
  if (!latest) return null;
  return buildCollectorCard({
    domain: "codebase",
    title: "Codebase Lines",
    value: formatNumber(latest.source.code + latest.test.code),
    sub: `${formatNumber(latest.source.code)} src · ${formatNumber(latest.test.code)} test`,
    dates: codebase.days.map((d) => d.date),
    values: codebase.days.map((d) => d.source.code + d.test.code),
    generatedAt: codebase.generatedAt,
    referenceIso,
    toneMode: "neutral",
  });
}

function buildCodeHealthCard(
  codeHealth: CodeHealthHistory,
  referenceIso: string,
): PulseCardSpec | null {
  const latest = codeHealth.days.at(-1);
  if (!latest) return null;
  const dupDays = codeHealth.days.filter((d) => d.duplication !== null);
  const useDup = dupDays.length >= 2;
  const totalTests =
    latest.tests.bunTestCases +
    latest.tests.rustTests +
    latest.tests.playwrightTests;
  const headline =
    latest.duplication !== null
      ? `${formatNumber(latest.duplication.totalLines)} dup`
      : `${formatNumber(totalTests)} tests`;
  return buildCollectorCard({
    domain: "health",
    title: "Code Health",
    value: headline,
    sub: `${formatNumber(totalTests)} tests · ${latest.sourceShape?.overLimitFiles ?? 0} over-limit`,
    dates: (useDup ? dupDays : codeHealth.days).map((d) => d.date),
    values: useDup
      ? dupDays.map((d) => d.duplication?.totalLines ?? 0)
      : codeHealth.days.map((d) => d.tests.bunTestCases),
    generatedAt: codeHealth.generatedAt,
    referenceIso,
    toneMode: useDup ? "lower-good" : "higher-good",
  });
}

function buildApiCard(
  apiSurface: ApiSurfaceHistory,
  referenceIso: string,
): PulseCardSpec | null {
  const latest = apiSurface.days.at(-1);
  if (!latest) return null;
  return buildCollectorCard({
    domain: "api",
    title: "API Surface",
    value: formatNumber(latest.endpoints),
    sub: "HTTP endpoints registered",
    dates: apiSurface.days.map((d) => d.date),
    values: apiSurface.days.map((d) => d.endpoints),
    generatedAt: apiSurface.generatedAt,
    referenceIso,
    toneMode: "neutral",
  });
}

function buildFormalCard(
  formal: FormalVerificationHistory,
  referenceIso: string,
): PulseCardSpec | null {
  const latest = formal.days.at(-1);
  if (!latest) return null;
  const leanCount = latest.lean.theorems + latest.lean.lemmas;
  return buildCollectorCard({
    domain: "formal",
    title: "Formal Verification",
    value: `${formatNumber(latest.tla.registeredModels)} TLA+`,
    sub: `${formatNumber(leanCount)} Lean · ${formatNumber(latest.rust.kaniProofs)} Kani`,
    dates: formal.days.map((d) => d.date),
    values: formal.days.map(
      (d) =>
        d.tla.registeredModels +
        d.lean.theorems +
        d.lean.lemmas +
        d.rust.kaniProofs,
    ),
    generatedAt: formal.generatedAt,
    referenceIso,
    toneMode: "higher-good",
  });
}

function buildCiCard(
  ciTimings: CiTimingsSummary | undefined,
  delivery: DeliverySummary | undefined,
  referenceIso: string,
): PulseCardSpec | null {
  if (!ciTimings && !delivery) return null;
  const primary =
    ciTimings?.workflows.find((wf) => wf.workflow === "ci.yml") ??
    ciTimings?.workflows[0];
  const generatedAt =
    ciTimings && delivery
      ? ciTimings.generatedAt > delivery.generatedAt
        ? ciTimings.generatedAt
        : delivery.generatedAt
      : (ciTimings?.generatedAt ?? delivery?.generatedAt ?? referenceIso);
  if (primary && primary.totals.wallP50Ms !== null) {
    const timed = primary.daily.filter((d) => d.wallP50Ms !== null);
    return buildCollectorCard({
      domain: "ci",
      title: "CI & Delivery",
      value: formatSpan(primary.totals.wallP50Ms),
      sub: delivery
        ? `ci.yml p50 · ${formatNumber(delivery.totals.mergedPrs)} merged PRs`
        : "ci.yml p50 wall clock",
      dates: timed.map((d) => d.date),
      values: timed.map((d) => d.wallP50Ms ?? 0),
      generatedAt,
      referenceIso,
      toneMode: "lower-good",
    });
  }
  if (!delivery) return null;
  return buildCollectorCard({
    domain: "ci",
    title: "CI & Delivery",
    value: `${formatNumber(delivery.totals.mergedPrs)} PRs`,
    sub: `median lead ${formatSpan(delivery.totals.medianLeadTimeMs)}`,
    dates: delivery.daily.map((d) => d.date),
    values: delivery.daily.map((d) => d.mergedPrs),
    generatedAt,
    referenceIso,
    toneMode: "neutral",
  });
}

function buildReviewsCard(
  reviews: ReviewsSummary,
  referenceIso: string,
): PulseCardSpec {
  const { totals } = reviews;
  const passRate =
    totals.reviewed > 0
      ? `${(((totals.reviewed - totals.blocking) / totals.reviewed) * 100).toFixed(1)}% pass`
      : "no verdicts";
  return buildCollectorCard({
    domain: "reviews",
    title: "Agent Reviews",
    value: `${formatNumber(totals.runs)} runs`,
    sub: `${passRate} · ${formatNumber(totals.matchedPrs)} PRs`,
    dates: reviews.daily.map((d) => d.date),
    values: reviews.daily.map((d) => d.runs),
    generatedAt: reviews.generatedAt,
    referenceIso,
    toneMode: "neutral",
  });
}

function renderPulseCard(card: PulseCardSpec): string {
  const deltaClass =
    card.deltaTone === "improved"
      ? "badge-good"
      : card.deltaTone === "regressed"
        ? "badge-bad"
        : "badge-neutral";
  const spark = renderSparklineSvg(card.sparkValues, card.deltaTone);
  const freshnessNode = card.freshness.stale
    ? `<span class="badge badge-warn pulse-stale" data-stale="true" title="Last updated ${escapeHtml(card.freshness.timestampIso)}">${escapeHtml(card.freshness.label)}</span>`
    : `<span class="pulse-fresh">${escapeHtml(card.freshness.label)}</span>`;

  return [
    `<a class="pulse-card" href="${escapeHtml(card.hash)}" data-pulse-domain="${escapeHtml(card.domain)}" data-jump-hash="${escapeHtml(card.hash)}">`,
    `<div class="kpi-head"><span class="kpi-dim">${escapeHtml(card.title)}</span><span class="badge ${deltaClass}">${escapeHtml(card.deltaText)}</span></div>`,
    `<div class="kpi-row"><strong class="kpi-val">${escapeHtml(card.value)}</strong>${spark}</div>`,
    `<div class="pulse-meta"><span class="kpi-sub">${escapeHtml(card.sub)}</span>${freshnessNode}</div>`,
    `</a>`,
  ].join("");
}

export interface PulseOverviewInput extends MetricsDatasets {
  readonly referenceIso: string;
}

/** Render the compact Executive Pulse Overview strip above the primary tabs. */
export function renderPulseOverview(input: PulseOverviewInput): string {
  const cards = [
    buildEpochsCard(input.epochs, input.referenceIso),
    buildCoreCard(input.rustCore, input.engineWorker, input.referenceIso),
    buildCodebaseCard(input.codebase, input.referenceIso),
    input.codeHealth
      ? buildCodeHealthCard(input.codeHealth, input.referenceIso)
      : null,
    buildApiCard(input.apiSurface, input.referenceIso),
    input.formal ? buildFormalCard(input.formal, input.referenceIso) : null,
    buildCiCard(input.ciTimings, input.delivery, input.referenceIso),
    input.reviews ? buildReviewsCard(input.reviews, input.referenceIso) : null,
  ].filter((card): card is PulseCardSpec => card !== null);

  if (cards.length === 0) return "";
  const staleCount = cards.filter((c) => c.freshness.stale).length;
  const staleBadge =
    staleCount > 0
      ? `<span class="badge badge-warn" data-pulse-stale-count="${staleCount}">${staleCount} stale collector${staleCount === 1 ? "" : "s"} (&gt;48h lag)</span>`
      : `<span class="badge badge-good">all feeds fresh</span>`;

  return [
    `<section class="pulse-strip" id="pulse-overview" aria-label="Executive Pulse Overview">`,
    `<div class="pulse-head">`,
    `<div class="pulse-title"><h2>Executive pulse</h2>${staleBadge}</div>`,
    `<div class="pulse-links"><a href="/data/index.json">JSON API</a> · <a href="/badges/endpoints.svg">SVG badges</a></div>`,
    `</div>`,
    `<div class="pulse-grid">${cards.map(renderPulseCard).join("\n")}</div>`,
    `</section>`,
  ].join("\n");
}
