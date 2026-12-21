/**
 * Pure CLI parsing, sanitization, SHA gating, JSON/path extraction, and
 * append-only history merge helpers for `collectNightlyProbes.ts`.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseNightlyProbesHistory } from "./nightlyProbes";
import {
  NIGHTLY_PROBE_NAMES,
  NIGHTLY_PROBES_SCHEMA_VERSION,
  type NightlyHardwareInfo,
  type NightlyProbeName,
  type NightlyProbeRun,
  type NightlyProbeStatus,
  type NightlyProbesHistory,
  type NightlyRunStatus,
} from "./nightlyProbesTypes";

export const DEFAULT_NIGHTLY_PROBE_TIMEOUT_MS = 300_000;

export interface CollectNightlyProbesOptions {
  readonly outPath: string;
  readonly force: boolean;
  readonly probes: readonly NightlyProbeName[];
  readonly timeoutMs: number;
  readonly json: boolean;
  readonly help: boolean;
}

export const COLLECT_NIGHTLY_PROBES_USAGE = `Usage: bun run metrics:nightly-probes [options]

Options:
  --out <file>          Output history path (default: $MATRIX_ARTIFACTS_DIR/tearleads/nightly-probes.json)
  --force               Run even when HEAD matches the latest recorded revision
  --probes <csv>        Subset of wasmSize,engineWorker,liveSites,inventory,canaries
  --timeout-ms <ms>     Per-command subprocess timeout in milliseconds (default: ${DEFAULT_NIGHTLY_PROBE_TIMEOUT_MS})
  --json                Print a compact JSON summary receipt to stdout
  -h, --help            Show this help message`;

function parseProbeList(raw: string): NightlyProbeName[] {
  const parts = raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error("--probes must specify at least one probe");
  }
  const seen = new Set<NightlyProbeName>();
  const out: NightlyProbeName[] = [];
  for (const part of parts) {
    const match = NIGHTLY_PROBE_NAMES.find((name) => name === part);
    if (!match) {
      throw new Error(
        `Unknown probe '${part}'. Expected one of: ${NIGHTLY_PROBE_NAMES.join(", ")}`,
      );
    }
    if (!seen.has(match)) {
      seen.add(match);
      out.push(match);
    }
  }
  return out;
}

function parsePositiveInt(raw: string, flag: string): number {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${flag} must be a positive integer (got '${raw}')`);
  }
  return parsed;
}

export function defaultNightlyProbesPath(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  dirExists: (path: string) => boolean = existsSync,
): string {
  const { MATRIX_ARTIFACTS_DIR } = env;
  const artifactsDir = MATRIX_ARTIFACTS_DIR?.trim();
  if (artifactsDir) {
    return resolve(artifactsDir, "tearleads", "nightly-probes.json");
  }
  const candidates = [
    resolve(repoRoot, "..", "matrix-artifacts"),
    resolve(repoRoot, "..", "..", "matrix-artifacts"),
    resolve(repoRoot, "..", "..", "..", "matrix-artifacts"),
  ];
  const existing = candidates.find((dir) => dirExists(dir));
  return resolve(
    existing ?? candidates[0] ?? resolve(repoRoot, "..", "matrix-artifacts"),
    "tearleads",
    "nightly-probes.json",
  );
}

type MutableCollectOptions = {
  -readonly [K in keyof CollectNightlyProbesOptions]: CollectNightlyProbesOptions[K];
};

const BOOL_FLAGS: ReadonlyMap<string, (o: MutableCollectOptions) => void> =
  new Map([
    [
      "--help",
      (o) => {
        o.help = true;
      },
    ],
    [
      "-h",
      (o) => {
        o.help = true;
      },
    ],
    [
      "--force",
      (o) => {
        o.force = true;
      },
    ],
    [
      "--json",
      (o) => {
        o.json = true;
      },
    ],
  ]);

const VALUE_FLAGS: ReadonlyMap<
  string,
  (o: MutableCollectOptions, value: string, outBaseDir: string) => void
> = new Map([
  [
    "--out",
    (o, v, outBaseDir) => {
      o.outPath = resolve(outBaseDir, v);
    },
  ],
  [
    "--probes",
    (o, v) => {
      o.probes = parseProbeList(v);
    },
  ],
  [
    "--timeout-ms",
    (o, v) => {
      o.timeoutMs = parsePositiveInt(v, "--timeout-ms");
    },
  ],
]);

export function parseCollectNightlyProbesArgs(
  argv: readonly string[],
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): CollectNightlyProbesOptions {
  const { INIT_CWD } = env;
  const initCwd = INIT_CWD?.trim();
  const outBaseDir = initCwd || repoRoot;
  const opts: MutableCollectOptions = {
    outPath: defaultNightlyProbesPath(repoRoot, env),
    force: false,
    probes: [...NIGHTLY_PROBE_NAMES],
    timeoutMs: DEFAULT_NIGHTLY_PROBE_TIMEOUT_MS,
    json: false,
    help: false,
  };
  const queue = [...argv];
  while (queue.length > 0) {
    const arg = queue.shift() ?? "";
    const boolSetter = BOOL_FLAGS.get(arg);
    if (boolSetter) {
      boolSetter(opts);
      continue;
    }
    const valueSetter = VALUE_FLAGS.get(arg);
    if (!valueSetter) throw new Error(`Unknown argument '${arg}'`);
    const value = queue.shift();
    if (!value || value.startsWith("--")) {
      throw new Error(`${arg} requires a value`);
    }
    valueSetter(opts, value, outBaseDir);
  }
  return opts;
}

/** Sanitizes an OS CPU model string to fit the closed schema (<= 80 chars, no PII/paths). */
export function sanitizeCpuModel(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .replace(/\S+@\S+/gu, "")
    .replace(/\S*[/\\]\S*/gu, "")
    .replace(/[0-9a-f]{12,}/giu, "")
    .replace(/[^A-Za-z0-9 _.,+()@-]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 80)
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

export function sanitizeCrateName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_.:()-]/gu, "_")
    .slice(0, 80);
  return cleaned.length > 0 ? cleaned : "(unnamed)";
}

export function shouldSkipUnchangedRevision(
  existing: NightlyProbesHistory | null,
  headRevision: string,
  force: boolean,
  selectedProbes: readonly NightlyProbeName[] = NIGHTLY_PROBE_NAMES,
): boolean {
  if (force || existing === null) return false;
  const latest = existing.runs.at(-1);
  if (!latest || latest.revision !== headRevision || latest.status !== "ok") {
    return false;
  }
  return selectedProbes.every((probe) => latest[probe].status === "ok");
}

/** Ensures newly appended `recordedAt` stays strictly monotonic even under clock skew. */
export function computeNextRecordedAt(
  existing: NightlyProbesHistory | null,
  nowMs: number = Date.now(),
): string {
  const prevRaw = existing?.runs.at(-1)?.recordedAt;
  const prevMs = prevRaw ? Date.parse(prevRaw) : Number.NaN;
  const nextMs = Number.isFinite(prevMs)
    ? Math.max(nowMs, prevMs + 1_000)
    : nowMs;
  return new Date(nextMs).toISOString();
}

export function computeRunStatus(
  statuses: readonly NightlyProbeStatus[],
): NightlyRunStatus {
  const attempted = statuses.filter((status) => status !== "skipped");
  if (attempted.length === 0) return "failed";
  const okCount = attempted.filter((status) => status === "ok").length;
  return okCount === attempted.length
    ? "ok"
    : okCount > 0
      ? "partial"
      : "failed";
}

/** Detects strict-CSP eval failures from `agent-tool perf measure` output. */
export function isCspEvalError(output: string): boolean {
  return /Content Security Policy|EvalError/u.test(output);
}

function tryParseJsonObject(raw: string): unknown {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

function findLineJsonObject(trimmed: string): unknown {
  const lines = trimmed.split(/\r?\n/u);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim() ?? "";
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    const parsed = tryParseJsonObject(line);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function collectCharOffsets(
  text: string,
  match: (ch: string, index: number) => boolean,
): number[] {
  const indices: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch !== undefined && match(ch, i)) indices.push(i);
  }
  return indices;
}

function findSpanJsonObject(trimmed: string): unknown {
  const starts = collectCharOffsets(
    trimmed,
    (ch, i) => ch === "{" && (i === 0 || trimmed[i - 1] === "\n"),
  ).slice(0, 32);
  const lineEnds = collectCharOffsets(
    trimmed,
    (ch, i) =>
      ch === "}" &&
      (i === trimmed.length - 1 ||
        trimmed[i + 1] === "\n" ||
        trimmed[i + 1] === "\r"),
  )
    .reverse()
    .slice(0, 32);
  for (const start of starts) {
    for (const end of lineEnds) {
      if (end <= start) break;
      const parsed = tryParseJsonObject(trimmed.slice(start, end + 1));
      if (parsed !== undefined) return parsed;
    }
  }
  return undefined;
}

/** Extract a JSON object from stdout, tolerating leading banners or trailing log lines. */
export function extractJsonFromOutput(stdout: string): unknown {
  const trimmed = stdout.trim();
  const parsed =
    tryParseJsonObject(trimmed) ??
    findLineJsonObject(trimmed) ??
    findSpanJsonObject(trimmed);
  if (parsed !== undefined) return parsed;
  throw new Error("Command output did not contain a JSON object");
}

export function extractCanaryReportPath(stdout: string): string | null {
  for (const line of stdout.split(/\r?\n/u)) {
    const match = /^Report:\s+(\S.+)$/u.exec(line.trim());
    if (match?.[1]) return match[1].trim();
  }
  return null;
}

function sameHardware(
  left: NightlyHardwareInfo,
  right: NightlyHardwareInfo,
): boolean {
  return (
    left.platform === right.platform &&
    left.arch === right.arch &&
    left.cpuModel === right.cpuModel
  );
}

/**
 * Refreshes `generatedAt` without adding a run when `HEAD` has not advanced,
 * so deploy freshness checks do not fail closed after quiet stretches.
 */
export function touchNightlyProbesHistory(
  existing: NightlyProbesHistory,
  generatedAt: string,
): NightlyProbesHistory {
  return parseNightlyProbesHistory({
    ...existing,
    generatedAt,
  });
}

/** Fail-closed guard preventing cross-host runs from mixing into one hardware history. */
export function assertMatchingHardware(
  existing: NightlyProbesHistory | null,
  hardware: NightlyHardwareInfo,
): void {
  if (
    existing &&
    existing.runs.length > 0 &&
    !sameHardware(existing.hardware, hardware)
  ) {
    throw new Error(
      `Hardware mismatch (${existing.hardware.platform}/${existing.hardware.arch}/${existing.hardware.cpuModel ?? "unknown"} vs ${hardware.platform}/${hardware.arch}/${hardware.cpuModel ?? "unknown"}); rotate or pass a new --out path before recording.`,
    );
  }
}

export function mergeNightlyProbesHistory(
  existing: NightlyProbesHistory | null,
  run: NightlyProbeRun,
  hardware: NightlyHardwareInfo,
  generatedAt: string,
): NightlyProbesHistory {
  assertMatchingHardware(existing, hardware);
  return parseNightlyProbesHistory({
    schemaVersion: NIGHTLY_PROBES_SCHEMA_VERSION,
    generatedAt,
    repo: "a2f0/tearleads",
    hardware,
    runs: [...(existing?.runs ?? []), run],
  });
}
