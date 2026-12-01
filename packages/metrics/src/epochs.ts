import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  METRIC_SPECS,
  type MetricDirection,
  type MetricSpec,
} from "./epochDescriptors";

export type StepVerdict =
  | "improved"
  | "regressed"
  | "changed"
  | "unchanged"
  | "baseline"
  | "missing";

export interface TopApiRoute {
  readonly route: string;
  readonly requests: number;
  readonly statements: number;
  readonly lockHoldStatements: number;
}

export interface TopClientQuery {
  readonly sql: string;
  readonly count: number;
  readonly durationMs: number;
}

export interface EpochCheckpoint {
  /** Unique hash-safe key, e.g. `e4/003-batch-document-pulls`. */
  readonly key: string;
  readonly epoch: number;
  readonly id: string;
  readonly seq: number;
  readonly shortName: string;
  readonly label: string;
  readonly kind: "baseline" | "checkpoint" | "final";
  readonly recordedAt: string;
  readonly revision: string;
  readonly pr?: number;
  readonly issues: readonly number[];
  readonly notes?: string;
  readonly agent?: string;
  readonly effort?: string;
  readonly values: Readonly<Record<string, number>>;
  readonly rawSnapshot: Readonly<Record<string, unknown>>;
  readonly topApiRoutes: readonly TopApiRoute[];
  readonly topClientQueries: readonly TopClientQuery[];
}

export interface EpochGroup {
  readonly epoch: number;
  readonly title: string;
  readonly startedAt: string;
  readonly status: "active" | "final";
  readonly checkpoints: readonly EpochCheckpoint[];
}

export interface EpochLedger {
  readonly epochs: readonly EpochGroup[];
  readonly checkpoints: readonly EpochCheckpoint[];
  readonly latestRecordedAt: string;
}

export interface StepDelta {
  readonly before: number | undefined;
  readonly after: number | undefined;
  readonly delta: number | undefined;
  readonly pct: number | undefined;
  readonly verdict: StepVerdict;
  /** Signed intensity: +1..+4 improvement, -1..-3 regression, 0 neutral/missing. */
  readonly level: number;
}

const EPOCH_DIR_PATTERN = /^epoch-([1-9]\d*)$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(
  record: Record<string, unknown>,
  key: string,
  path: string,
): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Expected non-empty string at ${path}.${key}`);
  }
  return value;
}

function readOptionalString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readOptionalNumber(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function readNumberArray(
  record: Record<string, unknown>,
  key: string,
): number[] {
  const value = record[key];
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is number =>
      typeof entry === "number" && Number.isFinite(entry),
  );
}

function parseKind(value: unknown, path: string): EpochCheckpoint["kind"] {
  if (value === "baseline" || value === "checkpoint" || value === "final") {
    return value;
  }
  throw new Error(`Unexpected checkpoint kind at ${path}: ${String(value)}`);
}

function parseTopRoutes(snapshot: Record<string, unknown>): TopApiRoute[] {
  const { canaries } = snapshot;
  if (!isRecord(canaries)) return [];
  const { topApiRoutes } = canaries;
  if (!Array.isArray(topApiRoutes)) return [];
  const routes: TopApiRoute[] = [];
  for (const item of topApiRoutes.slice(0, 8)) {
    if (!isRecord(item)) continue;
    const { route } = item;
    if (typeof route !== "string") continue;
    routes.push({
      route,
      requests: readOptionalNumber(item, "requests") ?? 0,
      statements: readOptionalNumber(item, "statements") ?? 0,
      lockHoldStatements: readOptionalNumber(item, "lockHoldStatements") ?? 0,
    });
  }
  return routes;
}

function parseTopQueries(snapshot: Record<string, unknown>): TopClientQuery[] {
  const { canaries } = snapshot;
  if (!isRecord(canaries)) return [];
  const { topClientQueries } = canaries;
  if (!Array.isArray(topClientQueries)) {
    return [];
  }
  const queries: TopClientQuery[] = [];
  for (const item of topClientQueries.slice(0, 8)) {
    if (!isRecord(item)) continue;
    const { sql } = item;
    if (typeof sql !== "string") continue;
    queries.push({
      sql,
      count: readOptionalNumber(item, "count") ?? 0,
      durationMs: readOptionalNumber(item, "durationMs") ?? 0,
    });
  }
  return queries;
}

function shortCheckpointName(epoch: number, id: string): string {
  const prefix = id.split("-")[0] ?? id;
  return `E${epoch}·${prefix}`;
}

function extractMetricValues(
  rawSnapshot: Record<string, unknown>,
): Record<string, number> {
  const values: Record<string, number> = {};
  for (const spec of METRIC_SPECS) {
    const value = spec.pick(rawSnapshot);
    if (value !== undefined) values[spec.key] = value;
  }
  return values;
}

async function loadCheckpointEntry(
  dir: string,
  epoch: number,
  entry: Record<string, unknown>,
  fallbackSeq: number,
): Promise<EpochCheckpoint> {
  const id = requireString(entry, "id", `epoch-${epoch}`);
  const snapshotFile = requireString(
    entry,
    "snapshotFile",
    `epoch-${epoch}/${id}`,
  );
  const rawSnapshot: unknown = JSON.parse(
    await readFile(join(dir, snapshotFile), "utf8"),
  );
  if (!isRecord(rawSnapshot)) {
    throw new Error(`Invalid snapshot object in ${dir}/${snapshotFile}`);
  }
  const pr = readOptionalNumber(entry, "pr");
  const { notes: rawNotes, kind: rawKind } = entry;
  const notes = typeof rawNotes === "string" ? rawNotes : undefined;
  const agent =
    readOptionalString(entry, "agent") ??
    readOptionalString(rawSnapshot, "agent");
  const effort =
    readOptionalString(entry, "effort") ??
    readOptionalString(rawSnapshot, "effort");
  return {
    key: `e${epoch}/${id}`,
    epoch,
    id,
    seq: readOptionalNumber(entry, "seq") ?? fallbackSeq,
    shortName: shortCheckpointName(epoch, id),
    label: requireString(entry, "label", `epoch-${epoch}/${id}`),
    kind: parseKind(rawKind, `epoch-${epoch}/${id}`),
    recordedAt: requireString(entry, "recordedAt", `epoch-${epoch}/${id}`),
    revision: requireString(entry, "revision", `epoch-${epoch}/${id}`),
    ...(pr !== undefined ? { pr } : {}),
    issues: readNumberArray(entry, "issues"),
    ...(notes ? { notes } : {}),
    ...(agent ? { agent } : {}),
    ...(effort ? { effort } : {}),
    values: extractMetricValues(rawSnapshot),
    rawSnapshot,
    topApiRoutes: parseTopRoutes(rawSnapshot),
    topClientQueries: parseTopQueries(rawSnapshot),
  };
}

async function loadEpochGroup(
  resultsDir: string,
  epoch: number,
): Promise<EpochGroup> {
  const dir = join(resultsDir, `epoch-${epoch}`);
  const rawManifest: unknown = JSON.parse(
    await readFile(join(dir, "manifest.json"), "utf8"),
  );
  if (!isRecord(rawManifest)) {
    throw new Error(`Invalid manifest in ${dir}`);
  }
  const { entries } = rawManifest;
  if (!Array.isArray(entries)) {
    throw new Error(`Invalid manifest in ${dir}`);
  }

  const checkpoints: EpochCheckpoint[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    checkpoints.push(
      await loadCheckpointEntry(dir, epoch, entry, checkpoints.length),
    );
  }

  const status = checkpoints.some((item) => item.kind === "final")
    ? "final"
    : "active";
  return {
    epoch,
    title: requireString(rawManifest, "title", `epoch-${epoch}`),
    startedAt: requireString(rawManifest, "startedAt", `epoch-${epoch}`),
    status,
    checkpoints,
  };
}

export async function loadEpochLedger(
  resultsDir: string,
): Promise<EpochLedger> {
  const entries = await readdir(resultsDir, { withFileTypes: true });
  const epochNumbers = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => EPOCH_DIR_PATTERN.exec(entry.name)?.[1])
    .filter((match): match is string => match !== undefined)
    .map((match) => Number.parseInt(match, 10))
    .sort((left, right) => left - right);

  const epochs = await Promise.all(
    epochNumbers.map((epoch) => loadEpochGroup(resultsDir, epoch)),
  );
  const checkpoints = epochs.flatMap((group) => group.checkpoints);
  const latestRecordedAt =
    checkpoints.at(-1)?.recordedAt ?? new Date(0).toISOString();
  return { epochs, checkpoints, latestRecordedAt };
}

function classifyIntensity(absPct: number, isGood: boolean): number {
  if (isGood) {
    if (absPct >= 25) return 4;
    if (absPct >= 10) return 3;
    if (absPct >= 3) return 2;
    return 1;
  }
  if (absPct >= 15) return -3;
  if (absPct >= 5) return -2;
  return -1;
}

export function computeStepDelta(
  before: number | undefined,
  after: number | undefined,
  direction: MetricDirection,
  noiseThresholdPct: number,
): StepDelta {
  if (after === undefined) {
    return {
      before,
      after,
      delta: undefined,
      pct: undefined,
      verdict: "missing",
      level: 0,
    };
  }
  if (before === undefined) {
    return {
      before,
      after,
      delta: undefined,
      pct: undefined,
      verdict: "baseline",
      level: 0,
    };
  }
  const delta = after - before;
  const pct = before === 0 ? (after === 0 ? 0 : 100) : (delta / before) * 100;
  const absPct = Math.abs(pct);
  if (delta === 0 || absPct <= noiseThresholdPct) {
    return { before, after, delta, pct, verdict: "unchanged", level: 0 };
  }
  if (direction === "neutral") {
    return { before, after, delta, pct, verdict: "changed", level: 0 };
  }
  const improved = delta < 0;
  return {
    before,
    after,
    delta,
    pct,
    verdict: improved ? "improved" : "regressed",
    level: classifyIntensity(absPct, improved),
  };
}

export function computeCheckpointDelta(
  spec: MetricSpec,
  beforeCp: EpochCheckpoint | undefined,
  afterCp: EpochCheckpoint,
): StepDelta {
  const afterVal = afterCp.values[spec.key];
  if (afterVal === undefined) {
    return computeStepDelta(
      undefined,
      undefined,
      spec.direction,
      spec.noiseThresholdPct,
    );
  }
  if (!beforeCp || beforeCp.epoch !== afterCp.epoch) {
    return computeStepDelta(
      undefined,
      afterVal,
      spec.direction,
      spec.noiseThresholdPct,
    );
  }
  if (spec.pickPair) {
    const pair = spec.pickPair(beforeCp.rawSnapshot, afterCp.rawSnapshot);
    if (!pair) {
      return computeStepDelta(
        undefined,
        afterVal,
        spec.direction,
        spec.noiseThresholdPct,
      );
    }
    return computeStepDelta(
      pair[0],
      pair[1],
      spec.direction,
      spec.noiseThresholdPct,
    );
  }
  return computeStepDelta(
    beforeCp.values[spec.key],
    afterVal,
    spec.direction,
    spec.noiseThresholdPct,
  );
}

export function summarizeMetricSpan(
  spec: MetricSpec,
  checkpoints: readonly EpochCheckpoint[],
): {
  readonly first?: {
    readonly checkpoint: EpochCheckpoint;
    readonly value: number;
  };
  readonly last?: {
    readonly checkpoint: EpochCheckpoint;
    readonly value: number;
  };
  readonly delta: StepDelta;
  readonly points: readonly (number | null)[];
} {
  const points = checkpoints.map((cp) => cp.values[spec.key] ?? null);
  let first:
    | { readonly checkpoint: EpochCheckpoint; readonly value: number }
    | undefined;
  let last:
    | { readonly checkpoint: EpochCheckpoint; readonly value: number }
    | undefined;
  for (const cp of checkpoints) {
    const value = cp.values[spec.key];
    if (value === undefined) continue;
    if (!first) first = { checkpoint: cp, value };
    last = { checkpoint: cp, value };
  }
  const pair =
    first && last && spec.pickPair
      ? spec.pickPair(first.checkpoint.rawSnapshot, last.checkpoint.rawSnapshot)
      : undefined;
  const delta = pair
    ? computeStepDelta(pair[0], pair[1], spec.direction, spec.noiseThresholdPct)
    : computeStepDelta(
        first?.value,
        last?.value,
        spec.direction,
        spec.noiseThresholdPct,
      );
  return {
    ...(first ? { first } : {}),
    ...(last ? { last } : {}),
    delta,
    points,
  };
}
