/**
 * Pure server-side SVG chart generators for performance epochs and codebase
 * growth. All charts emit clean, responsive viewBox SVGs with accessible labels
 * and data attributes for synchronized hover/keyboard tooltips.
 */

import type { MetricSpec } from "./epochs/epochDescriptors";
import { computeCheckpointDelta, type EpochCheckpoint } from "./epochs/epochs";
import { renderMilestoneMarkersSvg, type UnifiedMilestone } from "./milestones";
import { buildSvgAreaPath, buildSvgLinePath } from "./pageLogic";
import {
  escapeHtml,
  formatIsoDate,
  formatMetricValue,
  formatNumber,
  formatSignedPercent,
} from "./web";

interface ChartPoint {
  readonly index: number;
  readonly x: number;
  readonly y: number;
  readonly value: number;
  readonly checkpoint: EpochCheckpoint;
}

function buildBandsSvg(
  checkpoints: readonly EpochCheckpoint[],
  padLeft: number,
  innerW: number,
  padTop: number,
  innerH: number,
): string {
  if (checkpoints.length <= 1) return "";
  const stepX = innerW / (checkpoints.length - 1);
  const ranges: { epoch: number; start: number; end: number }[] = [];
  for (let index = 0; index < checkpoints.length; index++) {
    const epoch = checkpoints[index]?.epoch ?? 0;
    const prev = ranges.at(-1);
    if (!prev || prev.epoch !== epoch) {
      ranges.push({ epoch, start: index, end: index });
    } else {
      prev.end = index;
    }
  }
  if (ranges.length <= 1) return "";

  return ranges
    .map((range, bandIndex) => {
      const x1 =
        range.start === 0 ? padLeft : padLeft + (range.start - 0.5) * stepX;
      const x2 =
        range.end === checkpoints.length - 1
          ? padLeft + innerW
          : padLeft + (range.end + 0.5) * stepX;
      const fillRect =
        bandIndex % 2 === 1
          ? `<rect x="${x1.toFixed(1)}" y="${padTop}" width="${(x2 - x1).toFixed(1)}" height="${innerH}" fill="var(--chart-epoch-band)" />`
          : "";
      const divider =
        bandIndex > 0
          ? `<line x1="${x1.toFixed(1)}" y1="${padTop}" x2="${x1.toFixed(1)}" y2="${padTop + innerH}" stroke="var(--line)" stroke-dasharray="2 3" />`
          : "";
      const label = `<text x="${(x1 + 4).toFixed(1)}" y="${padTop + 11}" class="svg-epoch-tag">E${range.epoch}</text>`;
      return `${fillRect}${divider}${label}`;
    })
    .join("");
}

function computePoints(
  spec: MetricSpec,
  checkpoints: readonly EpochCheckpoint[],
  padLeft: number,
  padTop: number,
  innerW: number,
  innerH: number,
): {
  readonly points: readonly ChartPoint[];
  readonly minValue: number;
  readonly maxValue: number;
} {
  const present = checkpoints
    .map((checkpoint, index) => ({
      index,
      checkpoint,
      value: checkpoint.values[spec.key],
    }))
    .filter(
      (
        entry,
      ): entry is {
        index: number;
        checkpoint: EpochCheckpoint;
        value: number;
      } => entry.value !== undefined,
    );

  if (present.length === 0) {
    return { points: [], minValue: 0, maxValue: 1 };
  }
  const rawMin = Math.min(...present.map((item) => item.value));
  const rawMax = Math.max(...present.map((item) => item.value));
  const minValue =
    rawMin === rawMax ? Math.max(0, rawMin * 0.85) : rawMin * 0.94;
  const maxValue = rawMin === rawMax ? rawMax * 1.15 || 1 : rawMax * 1.05;
  const span = maxValue - minValue || 1;
  const denom = Math.max(1, checkpoints.length - 1);

  const points = present.map((item) => {
    const x =
      checkpoints.length === 1
        ? padLeft + innerW / 2
        : padLeft + (item.index / denom) * innerW;
    const y = padTop + innerH - ((item.value - minValue) / span) * innerH;
    return { ...item, x, y };
  });
  return { points, minValue, maxValue };
}

function segmentedPaths(points: readonly ChartPoint[]): string {
  if (points.length === 0) return "";
  const parts: string[] = [];
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    if (!pt) continue;
    const prev = points[i - 1];
    const contiguous = prev !== undefined && pt.index === prev.index + 1;
    parts.push(
      `${contiguous ? "L" : "M"}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`,
    );
  }
  return parts.join(" ");
}

function renderPointMarkers(
  spec: MetricSpec,
  points: readonly ChartPoint[],
  checkpoints: readonly EpochCheckpoint[],
  strokeColor: string,
): string {
  const baseline = points[0]?.value;
  return points
    .map((pt, pos) => {
      const prevCp = pt.index > 0 ? checkpoints[pt.index - 1] : undefined;
      const step = computeCheckpointDelta(spec, prevCp, pt.checkpoint);
      const stepText =
        step.pct !== undefined
          ? ` (${formatSignedPercent(step.pct)} step)`
          : "";
      const basePct =
        baseline && baseline > 0
          ? `${((pt.value / baseline) * 100).toFixed(1)}% of baseline`
          : "";
      const prPart = pt.checkpoint.pr ? ` · PR #${pt.checkpoint.pr}` : "";
      const tip = `${pt.checkpoint.shortName}${prPart} — ${spec.label}: ${formatMetricValue(pt.value, spec.unit)}${stepText}`;
      const indexedAttr =
        baseline && baseline > 0
          ? ` data-indexed="${((pt.value / baseline) * 100).toFixed(1)}"`
          : "";
      return `<circle class="pt" cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="3.2" fill="${strokeColor}" stroke="var(--surface)" stroke-width="1.5" tabindex="${pos === points.length - 1 ? "0" : "-1"}" role="button" data-cp="${escapeHtml(pt.checkpoint.key)}" data-value="${pt.value}" data-unit="${escapeHtml(spec.unit)}"${indexedAttr} data-base-note="${escapeHtml(basePct)}" aria-label="${escapeHtml(tip)}" />`;
    })
    .join("");
}

export function renderMetricTrendSvg(
  spec: MetricSpec,
  checkpoints: readonly EpochCheckpoint[],
  verdict: string,
): string {
  const width = 340;
  const height = 132;
  const padLeft = 10;
  const padRight = 10;
  const padTop = 14;
  const padBottom = 22;
  const innerW = width - padLeft - padRight;
  const innerH = height - padTop - padBottom;
  const { points, minValue, maxValue } = computePoints(
    spec,
    checkpoints,
    padLeft,
    padTop,
    innerW,
    innerH,
  );
  if (points.length === 0) {
    return `<div class="chart-empty">No measurements in this scope.</div>`;
  }

  const strokeColor =
    verdict === "regressed"
      ? "var(--danger)"
      : verdict === "improved"
        ? "var(--accent)"
        : "var(--ink-2)";
  const linePath = segmentedPaths(points);
  const firstPt = points[0];
  const lastPt = points.at(-1);
  const midY = (padTop + innerH / 2).toFixed(1);
  const botY = (padTop + innerH).toFixed(1);
  const bands = buildBandsSvg(checkpoints, padLeft, innerW, padTop, innerH);
  const markers = renderPointMarkers(spec, points, checkpoints, strokeColor);

  return [
    `<svg class="trend-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(spec.label)} trend across ${points.length} checkpoints" data-metric="${escapeHtml(spec.key)}" data-min="${minValue.toFixed(2)}" data-max="${maxValue.toFixed(2)}">`,
    bands,
    `<line x1="${padLeft}" y1="${padTop}" x2="${padLeft + innerW}" y2="${padTop}" stroke="var(--line)" stroke-opacity="0.55" />`,
    `<line x1="${padLeft}" y1="${midY}" x2="${padLeft + innerW}" y2="${midY}" stroke="var(--line)" stroke-opacity="0.4" stroke-dasharray="2 3" />`,
    `<line x1="${padLeft}" y1="${botY}" x2="${padLeft + innerW}" y2="${botY}" stroke="var(--line)" />`,
    `<path class="trend-line" d="${linePath}" fill="none" stroke="${strokeColor}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />`,
    markers,
    `<text x="${padLeft}" y="${height - 6}" class="svg-axis">${escapeHtml(firstPt ? firstPt.checkpoint.shortName : "")}</text>`,
    `<text x="${width - padRight}" y="${height - 6}" text-anchor="end" class="svg-axis">${escapeHtml(lastPt ? lastPt.checkpoint.shortName : "")}</text>`,
    `<text x="${width - padRight}" y="${padTop - 3}" text-anchor="end" class="svg-axis">${escapeHtml(formatMetricValue(maxValue, spec.unit))}</text>`,
    `<text x="${padLeft}" y="${padTop - 3}" class="svg-axis">${escapeHtml(formatMetricValue(minValue, spec.unit))}</text>`,
    "</svg>",
  ].join("");
}

export function renderSparklineSvg(
  values: readonly (number | null)[],
  verdict: string,
): string {
  const present = values.filter((v): v is number => v !== null);
  if (present.length < 2) return "";
  const width = 104;
  const height = 28;
  const pad = 3;
  const minVal = Math.min(...present);
  const maxVal = Math.max(...present);
  const span = maxVal - minVal || 1;
  const path = present
    .map((val, idx) => {
      const x = pad + (idx / (present.length - 1)) * (width - pad * 2);
      const y =
        pad + (height - pad * 2) - ((val - minVal) / span) * (height - pad * 2);
      return `${idx === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  const color =
    verdict === "regressed"
      ? "var(--danger)"
      : verdict === "improved"
        ? "var(--accent)"
        : "var(--ink-2)";
  return `<svg class="sparkline" viewBox="0 0 ${width} ${height}" aria-hidden="true"><path d="${path}" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" /></svg>`;
}

function renderCodebaseHitPoints(input: {
  readonly dates: readonly string[];
  readonly primary: readonly number[];
  readonly secondary?: readonly number[];
  readonly primaryLabel: string;
  readonly secondaryLabel?: string;
  readonly unit: string;
  readonly padLeft: number;
  readonly padTop: number;
  readonly innerW: number;
  readonly innerH: number;
  readonly maxValue: number;
}): string {
  const denom = Math.max(1, input.dates.length - 1);
  const sampleStep = Math.max(1, Math.floor(input.dates.length / 28));
  const hitIndices: number[] = [];
  for (let i = 0; i < input.dates.length; i += sampleStep) hitIndices.push(i);
  if (hitIndices.at(-1) !== input.dates.length - 1) {
    hitIndices.push(input.dates.length - 1);
  }
  return hitIndices
    .map((idx, pos) => {
      const date = input.dates[idx] ?? "";
      const pVal = input.primary[idx] ?? 0;
      const sVal = input.secondary?.[idx];
      const x = input.padLeft + (idx / denom) * input.innerW;
      const y =
        input.padTop + input.innerH - (pVal / input.maxValue) * input.innerH;
      const sText =
        sVal !== undefined && input.secondaryLabel
          ? `, ${input.secondaryLabel}: ${formatNumber(sVal)} ${input.unit}`
          : "";
      const tip = `${formatIsoDate(date)} — ${input.primaryLabel}: ${formatNumber(pVal)} ${input.unit}${sText}`;
      return `<circle class="pt cb-pt" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.4" fill="var(--accent)" stroke="var(--surface)" stroke-width="1.5" tabindex="${pos === hitIndices.length - 1 ? "0" : "-1"}" data-day-index="${idx}" data-date="${escapeHtml(date)}" aria-label="${escapeHtml(tip)}" />`;
    })
    .join("");
}

const PRIMARY_STROKE = 'stroke="var(--accent)" stroke-width="2"';
const SECONDARY_STROKE =
  'stroke="var(--chart-test)" stroke-width="2" stroke-dasharray="4 3"';

function renderKeyEntry(stroke: string, label: string): string {
  return `<li><svg class="cb-key-swatch" viewBox="0 0 22 6" aria-hidden="true"><line x1="1" y1="3" x2="21" y2="3" ${stroke} /></svg>${escapeHtml(label)}</li>`;
}

/** Mini key matching the strokes `renderCodebaseDualSvg` draws. */
export function renderCodebaseSeriesKey(input: {
  readonly primaryLabel: string;
  readonly secondaryLabel: string;
}): string {
  return `<ul class="cb-key">${renderKeyEntry(PRIMARY_STROKE, input.primaryLabel)}${renderKeyEntry(SECONDARY_STROKE, input.secondaryLabel)}</ul>`;
}

export function renderCodebaseDualSvg(input: {
  readonly id: string;
  readonly dates: readonly string[];
  readonly primary: readonly number[];
  readonly secondary?: readonly number[];
  readonly primaryLabel: string;
  readonly secondaryLabel?: string;
  readonly unit: string;
  readonly milestones?: readonly UnifiedMilestone[];
}): string {
  const width = 760;
  const height = 210;
  const padLeft = 10;
  const padRight = 10;
  const padTop = 18;
  const padBottom = 26;
  const innerW = width - padLeft - padRight;
  const innerH = height - padTop - padBottom;
  const maxValue =
    Math.max(1, ...input.primary, ...(input.secondary ?? [])) * 1.06;

  const toLine = (series: readonly number[]): string =>
    buildSvgLinePath(
      series,
      width,
      height,
      padLeft,
      padTop,
      padBottom,
      0,
      maxValue,
    );
  const toArea = (series: readonly number[]): string =>
    buildSvgAreaPath(
      series,
      width,
      height,
      padLeft,
      padTop,
      padBottom,
      0,
      maxValue,
    );

  const hits = renderCodebaseHitPoints({
    ...input,
    padLeft,
    padTop,
    innerW,
    innerH,
    maxValue,
  });

  const firstRaw = input.dates[0];
  const midRaw = input.dates[Math.floor(input.dates.length / 2)];
  const lastRaw = input.dates.at(-1);
  const firstDate = firstRaw ? formatIsoDate(firstRaw) : "";
  const midDate = midRaw ? formatIsoDate(midRaw) : "";
  const lastDate = lastRaw ? formatIsoDate(lastRaw) : "";
  const botY = (padTop + innerH).toFixed(1);
  const midY = (padTop + innerH / 2).toFixed(1);
  const secondaryAttr = input.secondaryLabel
    ? ` data-secondary-label="${escapeHtml(input.secondaryLabel)}"`
    : "";

  const milestoneOverlay = renderMilestoneMarkersSvg(
    input.dates,
    input.milestones,
    { padLeft, padTop, innerW, innerH },
  );

  return [
    `<svg class="cb-svg" id="${escapeHtml(input.id)}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(input.primaryLabel)} over time" data-primary-label="${escapeHtml(input.primaryLabel)}"${secondaryAttr}>`,
    `<line x1="${padLeft}" y1="${padTop}" x2="${padLeft + innerW}" y2="${padTop}" stroke="var(--line)" stroke-opacity="0.6" />`,
    `<line x1="${padLeft}" y1="${midY}" x2="${padLeft + innerW}" y2="${midY}" stroke="var(--line)" stroke-opacity="0.45" stroke-dasharray="2 3" />`,
    `<line x1="${padLeft}" y1="${botY}" x2="${padLeft + innerW}" y2="${botY}" stroke="var(--line)" />`,
    milestoneOverlay,
    `<path class="cb-area-primary" d="${toArea(input.primary)}" fill="var(--accent)" fill-opacity="0.12" />`,
    `<path class="cb-line-primary" d="${toLine(input.primary)}" fill="none" ${PRIMARY_STROKE} stroke-linejoin="round" />`,
    input.secondary
      ? `<path class="cb-line-secondary" d="${toLine(input.secondary)}" fill="none" ${SECONDARY_STROKE} stroke-linejoin="round" />`
      : "",
    `<path class="cb-line-ma" d="" fill="none" stroke="var(--warn)" stroke-width="2" stroke-dasharray="2 2" hidden />`,
    `<g class="cb-points">${hits}</g>`,
    `<text x="${padLeft}" y="${height - 6}" class="svg-axis cb-date-first">${escapeHtml(firstDate)}</text>`,
    `<text x="${(width / 2).toFixed(1)}" y="${height - 6}" text-anchor="middle" class="svg-axis cb-date-mid">${escapeHtml(midDate)}</text>`,
    `<text x="${width - padRight}" y="${height - 6}" text-anchor="end" class="svg-axis cb-date-last">${escapeHtml(lastDate)}</text>`,
    `<text class="svg-axis cb-max-label" x="${width - padRight}" y="${padTop - 4}" text-anchor="end">${escapeHtml(formatNumber(Math.round(maxValue)))} ${escapeHtml(input.unit)}</text>`,
    `<text class="svg-axis cb-mid-label" x="${padLeft}" y="${Number(midY) - 4}">${escapeHtml(formatNumber(Math.round(maxValue / 2)))} ${escapeHtml(input.unit)}</text>`,
    "</svg>",
  ].join("");
}
