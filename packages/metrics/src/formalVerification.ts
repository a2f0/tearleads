/**
 * Formal verification history (`packages/metrics/data/formalVerification.json`):
 * per commit day, the TLA+, Lean 4, and Rust Kani/Bolero surface that
 * `scripts/collectFormalMetrics.ts` reads from each historic checkout. The
 * schema is closed: the reader rejects missing, extra, or mistyped keys.
 */

import { readFile } from "node:fs/promises";

export const FORMAL_VERIFICATION_SCHEMA_VERSION = 1 as const;

export interface TlaSurface {
  /** `.tla` modules under `formal/`. */
  readonly specs: number;
  /** Non-blank lines across those modules. */
  readonly lines: number;
  /** Entries in `protocol-models.txt`, the models `check:protocol-models` runs. */
  readonly registeredModels: number;
  /** Entries in `protocol-negative-control-durations.txt`. */
  readonly negativeControls: number;
  /** Sum of recorded TLC seconds in `protocol-model-durations.txt`. */
  readonly modelCheckSeconds: number;
  /** Sum of recorded TLC seconds in `protocol-negative-control-durations.txt`. */
  readonly negativeControlSeconds: number;
  /** Rows of `| Model action | Production … |` abstraction-map tables. */
  readonly abstractionMapRows: number;
}

export interface LeanSurface {
  /** `.lean` files under `formal/` (Lake build output excluded). */
  readonly files: number;
  /** Non-blank lines across those files. */
  readonly lines: number;
  /** `theorem` declarations (including `private` and `protected`). */
  readonly theorems: number;
  /** `lemma` declarations. */
  readonly lemmas: number;
  /** Committed proof-vector fixtures (`formal/**\/vectors/*.json`). */
  readonly vectorFiles: number;
  /** Cases across every top-level array in those fixtures. */
  readonly vectorCases: number;
}

export interface RustFormalSurface {
  /** `#[kani::proof]` harnesses under `packages/core/crates/`. */
  readonly kaniProofs: number;
  /** `bolero::check!()` fuzz targets under `packages/core/crates/`. */
  readonly boleroTargets: number;
  /** Committed `.hex` seed corpus files. */
  readonly seedFiles: number;
  /** Seeds across those files (non-blank, non-comment lines). */
  readonly seedCases: number;
}

export interface FormalSurface {
  readonly tla: TlaSurface;
  readonly lean: LeanSurface;
  readonly rust: RustFormalSurface;
}

export interface FormalVerificationDay extends FormalSurface {
  readonly date: string;
  readonly revision: string;
}

export interface FormalVerificationHistory {
  readonly schemaVersion: typeof FORMAL_VERIFICATION_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly days: readonly FormalVerificationDay[];
}

const TLA_KEYS: readonly (keyof TlaSurface)[] = [
  "specs",
  "lines",
  "registeredModels",
  "negativeControls",
  "modelCheckSeconds",
  "negativeControlSeconds",
  "abstractionMapRows",
];
const LEAN_KEYS: readonly (keyof LeanSurface)[] = [
  "files",
  "lines",
  "theorems",
  "lemmas",
  "vectorFiles",
  "vectorCases",
];
const RUST_KEYS: readonly (keyof RustFormalSurface)[] = [
  "kaniProofs",
  "boleroTargets",
  "seedFiles",
  "seedCases",
];
const DAY_KEYS = ["date", "revision", "tla", "lean", "rust"] as const;
const ROOT_KEYS = ["schemaVersion", "generatedAt", "days"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireExactKeys(
  value: unknown,
  keys: readonly string[],
  path: string,
): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`Expected object at ${path}`);
  const expected = new Set(keys);
  for (const key of Object.keys(value)) {
    if (!expected.has(key)) throw new Error(`Unexpected key ${path}.${key}`);
  }
  for (const key of keys) {
    if (!(key in value)) throw new Error(`Missing key ${path}.${key}`);
  }
  return value;
}

function requireCount(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Expected non-negative integer at ${path}`);
  }
  return value;
}

/** Reads `keys` from an object that holds exactly those count keys. */
function countReader<K extends string>(
  value: unknown,
  keys: readonly K[],
  path: string,
): (key: K) => number {
  const record = requireExactKeys(value, keys, path);
  return (key) => requireCount(record[key], `${path}.${key}`);
}

function parseTla(value: unknown, path: string): TlaSurface {
  const count = countReader(value, TLA_KEYS, path);
  return {
    specs: count("specs"),
    lines: count("lines"),
    registeredModels: count("registeredModels"),
    negativeControls: count("negativeControls"),
    modelCheckSeconds: count("modelCheckSeconds"),
    negativeControlSeconds: count("negativeControlSeconds"),
    abstractionMapRows: count("abstractionMapRows"),
  };
}

function parseLean(value: unknown, path: string): LeanSurface {
  const count = countReader(value, LEAN_KEYS, path);
  return {
    files: count("files"),
    lines: count("lines"),
    theorems: count("theorems"),
    lemmas: count("lemmas"),
    vectorFiles: count("vectorFiles"),
    vectorCases: count("vectorCases"),
  };
}

function parseRust(value: unknown, path: string): RustFormalSurface {
  const count = countReader(value, RUST_KEYS, path);
  return {
    kaniProofs: count("kaniProofs"),
    boleroTargets: count("boleroTargets"),
    seedFiles: count("seedFiles"),
    seedCases: count("seedCases"),
  };
}

function parseDay(value: unknown, index: number): FormalVerificationDay {
  const path = `days[${index}]`;
  const { date, revision, tla, lean, rust } = requireExactKeys(
    value,
    DAY_KEYS,
    path,
  );
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(date)) {
    throw new Error(`Invalid ISO date at ${path}.date`);
  }
  if (typeof revision !== "string" || !/^[0-9a-f]{40}$/u.test(revision)) {
    throw new Error(`Expected a full commit OID at ${path}.revision`);
  }
  return {
    date,
    revision,
    tla: parseTla(tla, `${path}.tla`),
    lean: parseLean(lean, `${path}.lean`),
    rust: parseRust(rust, `${path}.rust`),
  };
}

export function parseFormalVerificationHistory(
  text: string,
): FormalVerificationHistory {
  const { schemaVersion, generatedAt, days } = requireExactKeys(
    JSON.parse(text),
    ROOT_KEYS,
    "root",
  );
  if (schemaVersion !== FORMAL_VERIFICATION_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported formal verification schemaVersion: ${String(schemaVersion)}`,
    );
  }
  if (
    typeof generatedAt !== "string" ||
    Number.isNaN(Date.parse(generatedAt))
  ) {
    throw new Error("Expected an ISO timestamp at root.generatedAt");
  }
  if (!Array.isArray(days)) throw new Error("Expected array at root.days");
  const parsed = days.map(parseDay);
  for (let index = 1; index < parsed.length; index++) {
    const previous = parsed[index - 1]?.date ?? "";
    if ((parsed[index]?.date ?? "") <= previous) {
      throw new Error(`days[${index}].date must follow ${previous}`);
    }
  }
  return {
    schemaVersion: FORMAL_VERIFICATION_SCHEMA_VERSION,
    generatedAt,
    days: parsed,
  };
}

export async function loadFormalVerificationHistory(
  filePath: string,
): Promise<FormalVerificationHistory> {
  return parseFormalVerificationHistory(await readFile(filePath, "utf8"));
}

interface DayTarget {
  readonly date: string;
  readonly revision: string;
}

/**
 * Commit days whose recorded revision is missing or no longer HEAD's last
 * commit of that day; every day is pending with `full`.
 */
export function findPendingFormalDays(
  targets: readonly DayTarget[],
  recorded: readonly FormalVerificationDay[],
  full: boolean,
): DayTarget[] {
  if (full) return [...targets];
  const byDate = new Map(recorded.map((day) => [day.date, day.revision]));
  return targets.filter(
    (target) => byDate.get(target.date) !== target.revision,
  );
}

/** HEAD's commit days in order, each from `measured` or else `recorded`. */
export function mergeFormalDays(
  targets: readonly DayTarget[],
  recorded: readonly FormalVerificationDay[],
  measured: readonly FormalVerificationDay[],
): FormalVerificationDay[] {
  const byDate = new Map(recorded.map((day) => [day.date, day]));
  for (const day of measured) byDate.set(day.date, day);
  return targets.flatMap((target) => {
    const day = byDate.get(target.date);
    return day && day.revision === target.revision ? [day] : [];
  });
}

/** One day per line, so each collector run diffs as appended lines. */
export function formatFormalVerificationHistory(
  history: FormalVerificationHistory,
): string {
  const days = history.days
    .map((day) => `    ${JSON.stringify(day)}`)
    .join(",\n");
  return [
    "{",
    `  "schemaVersion": ${history.schemaVersion},`,
    `  "generatedAt": ${JSON.stringify(history.generatedAt)},`,
    '  "days": [',
    ...(days ? [days] : []),
    "  ]",
    "}",
    "",
  ].join("\n");
}
