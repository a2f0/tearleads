/**
 * Unified milestone registry (`packages/metrics/data/milestones.json`) and
 * pure helpers for combining curated architecture events with derived epoch
 * boundaries and collector transitions, then projecting them as synchronized
 * vertical markers onto daily/weekly time-series SVG charts.
 */

import { readFile } from "node:fs/promises";
import type { EngineWorkerLedger } from "./engineWorker";
import type { EpochLedger } from "./epochs/epochs";
import {
  expectArray,
  expectEnum,
  expectExactObject,
  expectNonNegInt,
  isRealCalendarDate,
} from "./reviews/reviewsFields";
import { projectDateFraction } from "./timeSeriesLogic";
import { escapeHtml, formatIsoDate } from "./web";

export const MILESTONES_SCHEMA_VERSION = 1 as const;

const MILESTONE_CATEGORIES = [
  "architecture",
  "performance",
  "formal",
  "quality",
  "epoch",
  "tooling",
] as const;

export type MilestoneCategory = (typeof MILESTONE_CATEGORIES)[number];
export type MilestoneSource = "curated" | "derived";

export interface CuratedMilestone {
  readonly id: string;
  readonly date: string;
  readonly label: string;
  readonly shortLabel: string;
  readonly category: MilestoneCategory;
  readonly pr: number | null;
  readonly description: string;
}

export interface MilestoneRegistry {
  readonly schemaVersion: typeof MILESTONES_SCHEMA_VERSION;
  readonly milestones: readonly CuratedMilestone[];
}

export interface UnifiedMilestone extends CuratedMilestone {
  readonly source: MilestoneSource;
}

export interface ProjectedMilestoneGroup {
  readonly date: string;
  readonly fraction: number;
  readonly milestones: readonly UnifiedMilestone[];
}

export interface ToolTransitionInput {
  readonly id: string;
  readonly date: string;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
  readonly pr?: number | null;
}

const ROOT_KEYS: ReadonlySet<string> = new Set(["schemaVersion", "milestones"]);
const ITEM_KEYS: ReadonlySet<string> = new Set([
  "id",
  "date",
  "label",
  "shortLabel",
  "category",
  "pr",
  "description",
]);
const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SAFE_TEXT_PATTERN = /^[^\p{Cc}<>]+$/u;
const SUBJECT = "milestones registry";

function expectSafeString(
  value: unknown,
  label: string,
  maxLength: number,
): string {
  if (typeof value !== "string") {
    throw new Error(`Expected string for ${label}`);
  }
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > maxLength ||
    !SAFE_TEXT_PATTERN.test(trimmed)
  ) {
    throw new Error(`Invalid text for ${label}`);
  }
  return trimmed;
}

function parseCuratedMilestone(raw: unknown, index: number): CuratedMilestone {
  const path = `milestones[${index}]`;
  const {
    id: rawId,
    date,
    pr: prRaw,
    label,
    shortLabel,
    category,
    description,
  } = expectExactObject(raw, ITEM_KEYS, path, SUBJECT);
  const id = expectSafeString(rawId, `${path}.id`, 64);
  if (!ID_PATTERN.test(id)) {
    throw new Error(`Expected kebab-case id at ${path}.id: ${id}`);
  }
  if (!isRealCalendarDate(date)) {
    throw new Error(`Invalid YYYY-MM-DD date at ${path}.date`);
  }
  let pr: number | null = null;
  if (prRaw !== null) {
    const parsedPr = expectNonNegInt(prRaw, `${path}.pr`);
    if (parsedPr < 1) {
      throw new Error(`Expected positive integer PR number at ${path}.pr`);
    }
    pr = parsedPr;
  }
  return {
    id,
    date,
    label: expectSafeString(label, `${path}.label`, 80),
    shortLabel: expectSafeString(shortLabel, `${path}.shortLabel`, 20),
    category: expectEnum(
      category,
      MILESTONE_CATEGORIES,
      "category",
      `${path}.category`,
    ),
    pr,
    description: expectSafeString(description, `${path}.description`, 200),
  };
}

/** Validate parsed JSON against the closed `MilestoneRegistry` schema v1. */
export function parseMilestoneRegistry(raw: unknown): MilestoneRegistry {
  const { schemaVersion, milestones: rawMilestones } = expectExactObject(
    raw,
    ROOT_KEYS,
    "root",
    SUBJECT,
  );
  if (schemaVersion !== MILESTONES_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported milestones schemaVersion: ${String(schemaVersion)}`,
    );
  }
  const items = expectArray(rawMilestones, "milestones");
  const seen = new Set<string>();
  const milestones: CuratedMilestone[] = [];
  let prevDate = "";
  for (let i = 0; i < items.length; i++) {
    const entry = parseCuratedMilestone(items[i], i);
    if (seen.has(entry.id)) {
      throw new Error(`Duplicate milestone id '${entry.id}'`);
    }
    if (i > 0 && entry.date < prevDate) {
      throw new Error(
        `Milestones must be ordered chronologically (${prevDate} -> ${entry.date})`,
      );
    }
    seen.add(entry.id);
    prevDate = entry.date;
    milestones.push(entry);
  }
  return { schemaVersion: MILESTONES_SCHEMA_VERSION, milestones };
}

export async function loadMilestoneRegistry(
  filePath: string,
): Promise<MilestoneRegistry> {
  return parseMilestoneRegistry(JSON.parse(await readFile(filePath, "utf8")));
}

function addDerivedMilestone(
  byId: Map<string, UnifiedMilestone>,
  entry: Omit<UnifiedMilestone, "source">,
): void {
  if (!isRealCalendarDate(entry.date) || byId.has(entry.id)) return;
  byId.set(entry.id, { ...entry, source: "derived" });
}

function appendEpochMilestones(
  byId: Map<string, UnifiedMilestone>,
  epochs: EpochLedger,
): void {
  for (const group of epochs.epochs) {
    addDerivedMilestone(byId, {
      id: `epoch-${group.epoch}-start`,
      date: group.startedAt.slice(0, 10),
      label: `Epoch ${group.epoch} started`,
      shortLabel: `Epoch ${group.epoch}`,
      category: "epoch",
      pr: null,
      description: `${group.title} (${group.checkpoints.length} checkpoints, ${group.status}).`,
    });
  }
}

function compareUnifiedMilestones(
  left: UnifiedMilestone,
  right: UnifiedMilestone,
): number {
  if (left.date !== right.date) return left.date < right.date ? -1 : 1;
  if (left.source !== right.source) return left.source === "curated" ? -1 : 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/**
 * Combine curated milestones with derived Epoch boundaries, initial engine-worker
 * baseline, and optional tooling transitions. Deduplicates by `id` (curated wins)
 * and sorts chronologically by `date`, then `source`, then `id`.
 */
export function buildUnifiedMilestones(input: {
  readonly curated?: MilestoneRegistry | undefined;
  readonly epochs: EpochLedger;
  readonly engineWorker?: EngineWorkerLedger | undefined;
  readonly toolTransitions?: readonly ToolTransitionInput[] | undefined;
}): UnifiedMilestone[] {
  const byId = new Map<string, UnifiedMilestone>();
  for (const item of input.curated?.milestones ?? []) {
    byId.set(item.id, { ...item, source: "curated" });
  }
  appendEpochMilestones(byId, input.epochs);

  const firstEngineCp = input.engineWorker?.checkpoints[0];
  if (firstEngineCp) {
    addDerivedMilestone(byId, {
      id: "engine-worker-baseline",
      date: firstEngineCp.recordedAt.slice(0, 10),
      label: "Engine worker benchmark baseline",
      shortLabel: "EW Base",
      category: "performance",
      pr: firstEngineCp.pr ?? null,
      description: `Cross-browser /engine-worker.js benchmark ledger started (${firstEngineCp.id}).`,
    });
  }

  for (const transition of input.toolTransitions ?? []) {
    addDerivedMilestone(byId, {
      id: transition.id,
      date: transition.date,
      label: transition.label,
      shortLabel: transition.shortLabel,
      category: "tooling",
      pr: transition.pr ?? null,
      description: transition.description,
    });
  }

  return [...byId.values()].sort(compareUnifiedMilestones);
}

/** Group milestones falling inside `dates` by calendar date with fractional X position. */
export function projectMilestonesToDates(
  dates: readonly string[],
  milestones: readonly UnifiedMilestone[],
): ProjectedMilestoneGroup[] {
  if (dates.length < 2 || milestones.length === 0) return [];
  const grouped = new Map<string, UnifiedMilestone[]>();
  for (const item of milestones) {
    const fraction = projectDateFraction(dates, item.date);
    if (fraction === null) continue;
    const list = grouped.get(item.date);
    if (list) list.push(item);
    else grouped.set(item.date, [item]);
  }
  const out: ProjectedMilestoneGroup[] = [];
  for (const [date, list] of grouped.entries()) {
    const fraction = projectDateFraction(dates, date);
    if (fraction === null) continue;
    out.push({ date, fraction, milestones: list });
  }
  return out.sort((left, right) => left.fraction - right.fraction);
}

function formatMilestoneTooltip(group: ProjectedMilestoneGroup): string {
  const details = group.milestones
    .map((m) => {
      const prText = m.pr !== null ? ` (PR #${m.pr})` : "";
      return `${m.label}${prText}: ${m.description}`;
    })
    .join(" · ");
  return `${formatIsoDate(group.date)} — ${details}`;
}

function compactGroupLabel(group: ProjectedMilestoneGroup): string {
  const first = group.milestones[0];
  if (!first) return "";
  return group.milestones.length > 1
    ? `${first.shortLabel} +${group.milestones.length - 1}`
    : first.shortLabel;
}

/**
 * Shared SVG overlay rendering vertical dashed milestone markers, accessible
 * tooltip points, and collision-avoided labels for any date-axis SVG chart.
 */
export function renderMilestoneMarkersSvg(
  dates: readonly string[],
  milestones: readonly UnifiedMilestone[] | undefined,
  geometry: {
    readonly padLeft: number;
    readonly padTop: number;
    readonly innerW: number;
    readonly innerH: number;
  },
): string {
  if (!milestones || milestones.length === 0) return "";
  const projected = projectMilestonesToDates(dates, milestones);
  if (projected.length === 0) return "";

  const { padLeft, padTop, innerW, innerH } = geometry;
  const botY = (padTop + innerH).toFixed(1);
  const minLabelGapPx = 54;
  let lastLabelX = Number.NEGATIVE_INFINITY;

  const nodes = projected.map((group, idx) => {
    const x = padLeft + group.fraction * innerW;
    const xStr = x.toFixed(1);
    const tip = formatMilestoneTooltip(group);
    const ids = group.milestones.map((m) => m.id).join(",");
    const showLabel =
      x - lastLabelX >= minLabelGapPx &&
      x >= padLeft + 18 &&
      x <= padLeft + innerW - 32;
    if (showLabel) lastLabelX = x;
    const labelText = compactGroupLabel(group);
    const labelNode = `<text class="svg-ms-tag" x="${(x + 3).toFixed(1)}" y="${(padTop + 10).toFixed(1)}"${showLabel ? "" : " hidden"}>${escapeHtml(labelText)}</text>`;
    const tabIndex = idx === projected.length - 1 ? "0" : "-1";
    return [
      `<g class="ms-marker" data-ms-date="${escapeHtml(group.date)}" data-ms-ids="${escapeHtml(ids)}">`,
      `<line class="ms-line" x1="${xStr}" y1="${padTop}" x2="${xStr}" y2="${botY}" stroke="var(--line-strong)" stroke-opacity="0.55" stroke-dasharray="2 3" />`,
      labelNode,
      `<circle class="pt ms-pt" cx="${xStr}" cy="${(padTop + 3).toFixed(1)}" r="2.8" fill="var(--warn)" stroke="var(--surface)" stroke-width="1.2" tabindex="${tabIndex}" data-ms-date="${escapeHtml(group.date)}" aria-label="${escapeHtml(tip)}" />`,
      `</g>`,
    ].join("");
  });
  return `<g class="ms-markers">${nodes.join("")}</g>`;
}
