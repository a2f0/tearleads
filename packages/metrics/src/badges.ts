/**
 * Self-hosted shields-style SVG badge generator for `/badges/*.svg` on
 * metrics.tearleads.com. Pure, accessible, zero external requests.
 */

import { latestEngineWasmAsset } from "./engineWorkerView";
import { formatSpan } from "./reviewsViewParts";
import type { MetricsDatasets } from "./staticExportMappers";
import { escapeHtml, formatNumber } from "./web";

const BADGE_LABEL_BG = "#333333";
const BADGE_ACCENT = "#1f8a4c";
const BADGE_TEAL = "#2a9d8f";
const BADGE_PURPLE = "#7c4dff";
const BADGE_BLUE = "#3178c6";
const BADGE_NEUTRAL = "#636363";

function escapeXml(value: string): string {
  return escapeHtml(value).replaceAll("'", "&apos;");
}

function estimateTextWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    if ("ilI1.,|:;!' ".includes(ch)) width += 4.2;
    else if ("mwMW".includes(ch)) width += 8.6;
    else if (/[A-Z]/.test(ch)) width += 7.2;
    else width += 6.2;
  }
  return Math.ceil(width);
}

function formatMiB(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${formatNumber(bytes)} B`;
}

/** Render one accessible flat shields-style SVG badge. */
export function renderSvgBadge(
  label: string,
  value: string,
  color: string,
): string {
  const pad = 10;
  const labelW = estimateTextWidth(label) + pad * 2;
  const valueW = estimateTextWidth(value) + pad * 2;
  const totalW = labelW + valueW;
  const labelX = (labelW / 2) * 10;
  const valueX = (labelW + valueW / 2) * 10;
  const safeLabel = escapeXml(label);
  const safeValue = escapeXml(value);
  const accessible = `${safeLabel}: ${safeValue}`;
  const labelTextLen = (labelW - pad) * 10;
  const valueTextLen = (valueW - pad) * 10;

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalW}" height="20" role="img" aria-label="${accessible}">`,
    `<title>${accessible}</title>`,
    `<linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient>`,
    `<clipPath id="r"><rect width="${totalW}" height="20" rx="3" fill="#fff"/></clipPath>`,
    `<g clip-path="url(#r)">`,
    `<rect width="${labelW}" height="20" fill="${BADGE_LABEL_BG}"/>`,
    `<rect x="${labelW}" width="${valueW}" height="20" fill="${escapeXml(color)}"/>`,
    `<rect width="${totalW}" height="20" fill="url(#s)"/>`,
    `</g>`,
    `<g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" text-rendering="geometricPrecision" font-size="110">`,
    `<text aria-hidden="true" x="${labelX}" y="150" fill="#010101" fill-opacity=".3" transform="scale(.1)" textLength="${labelTextLen}" lengthAdjust="spacingAndGlyphs">${safeLabel}</text>`,
    `<text x="${labelX}" y="140" transform="scale(.1)" fill="#fff" textLength="${labelTextLen}" lengthAdjust="spacingAndGlyphs">${safeLabel}</text>`,
    `<text aria-hidden="true" x="${valueX}" y="150" fill="#010101" fill-opacity=".3" transform="scale(.1)" textLength="${valueTextLen}" lengthAdjust="spacingAndGlyphs">${safeValue}</text>`,
    `<text x="${valueX}" y="140" transform="scale(.1)" fill="#fff" textLength="${valueTextLen}" lengthAdjust="spacingAndGlyphs">${safeValue}</text>`,
    `</g>`,
    `</svg>`,
    "",
  ].join("");
}

export type BadgeRenderInput = Pick<
  MetricsDatasets,
  "apiSurface" | "formal" | "engineWorker" | "ciTimings" | "reviews"
>;

/**
 * Emit all six self-hosted `/badges/*.svg` assets. Optional feeds emit `"n/a"`
 * in neutral gray when absent so badge URLs stay live across CI and production.
 */
export function renderAllBadges(
  input: BadgeRenderInput,
): ReadonlyMap<string, string> {
  const latestApi = input.apiSurface.days.at(-1);
  const latestFormal = input.formal?.days.at(-1);
  const engineAsset = input.engineWorker
    ? latestEngineWasmAsset(input.engineWorker)
    : null;
  const primaryCi =
    input.ciTimings?.workflows.find((wf) => wf.workflow === "ci.yml") ??
    input.ciTimings?.workflows.find((wf) => wf.totals.runs > 0) ??
    input.ciTimings?.workflows[0];
  const ciP50 = primaryCi?.totals.wallP50Ms ?? null;

  const endpointsVal = latestApi ? formatNumber(latestApi.endpoints) : "n/a";
  const tlaVal = latestFormal
    ? formatNumber(latestFormal.tla.registeredModels)
    : "n/a";
  const leanVal = latestFormal
    ? formatNumber(latestFormal.lean.theorems + latestFormal.lean.lemmas)
    : "n/a";
  const wasmVal = engineAsset ? formatMiB(engineAsset.gzipBytes) : "n/a";
  const ciVal = ciP50 !== null ? formatSpan(ciP50) : "n/a";
  const reviewVal = input.reviews
    ? formatNumber(input.reviews.totals.runs)
    : "n/a";

  return new Map<string, string>([
    [
      "badges/endpoints.svg",
      renderSvgBadge(
        "API endpoints",
        endpointsVal,
        latestApi ? BADGE_ACCENT : BADGE_NEUTRAL,
      ),
    ],
    [
      "badges/tla-models.svg",
      renderSvgBadge(
        "TLA+ models",
        tlaVal,
        latestFormal ? BADGE_PURPLE : BADGE_NEUTRAL,
      ),
    ],
    [
      "badges/lean-theorems.svg",
      renderSvgBadge(
        "Lean theorems",
        leanVal,
        latestFormal ? BADGE_TEAL : BADGE_NEUTRAL,
      ),
    ],
    [
      "badges/engine-wasm.svg",
      renderSvgBadge(
        "engine WASM",
        wasmVal,
        engineAsset ? BADGE_BLUE : BADGE_NEUTRAL,
      ),
    ],
    [
      "badges/ci-p50.svg",
      renderSvgBadge(
        "CI p50",
        ciVal,
        ciP50 !== null ? BADGE_ACCENT : BADGE_NEUTRAL,
      ),
    ],
    [
      "badges/review-runs.svg",
      renderSvgBadge(
        "review runs",
        reviewVal,
        input.reviews ? BADGE_ACCENT : BADGE_NEUTRAL,
      ),
    ],
  ]);
}
