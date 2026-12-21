/**
 * Formal verification history (`packages/metrics/data/formalVerification.json`):
 * per commit day, the TLA+, Lean 4, and Rust Kani/Bolero surface that
 * `scripts/collectFormalMetrics.ts` reads from each historic checkout. The
 * schema is closed: the reader rejects missing, extra, or mistyped keys.
 */

import { readFile } from "node:fs/promises";

export const FORMAL_VERIFICATION_SCHEMA_VERSION = 1 as const;

/**
 * Per-layer counts. TLA+: `.tla` modules under `formal/` and their non-blank
 * lines, `protocol-models.txt` entries, negative controls and the TLC seconds
 * recorded in the two `protocol-*-durations.txt` ledgers, and abstraction-map
 * table rows. Lean: `.lean` files and non-blank lines, `theorem` and `lemma`
 * declarations, vector fixtures and their cases. Rust: `#[kani::proof]`
 * harnesses, `bolero::check!()` targets, `.hex` corpus files and seeds.
 */
const TLA_KEYS = [
  "specs",
  "lines",
  "registeredModels",
  "negativeControls",
  "modelCheckSeconds",
  "negativeControlSeconds",
  "abstractionMapRows",
] as const;
const LEAN_KEYS = [
  "files",
  "lines",
  "theorems",
  "lemmas",
  "vectorFiles",
  "vectorCases",
] as const;
const RUST_KEYS = [
  "kaniProofs",
  "boleroTargets",
  "seedFiles",
  "seedCases",
] as const;
const DAY_KEYS = ["date", "revision", "tla", "lean", "rust"] as const;
const ROOT_KEYS = ["schemaVersion", "generatedAt", "days"] as const;

type Counts<K extends string> = { readonly [P in K]: number };
export type TlaSurface = Counts<(typeof TLA_KEYS)[number]>;
export type LeanSurface = Counts<(typeof LEAN_KEYS)[number]>;
export type RustFormalSurface = Counts<(typeof RUST_KEYS)[number]>;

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

function isCount(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function hasCounts<K extends string>(
  record: Record<string, unknown>,
  keys: readonly K[],
): record is Record<string, unknown> & Counts<K> {
  return keys.every((key) => isCount(record[key]));
}

/** An object holding exactly `keys`, each a non-negative integer. */
function parseCounts<K extends string>(
  value: unknown,
  keys: readonly K[],
  path: string,
): Counts<K> {
  const record = requireExactKeys(value, keys, path);
  if (!hasCounts(record, keys)) {
    const bad = keys.find((key) => !isCount(record[key]));
    throw new Error(`Expected non-negative integer at ${path}.${bad}`);
  }
  return record;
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
    tla: parseCounts(tla, TLA_KEYS, `${path}.tla`),
    lean: parseCounts(lean, LEAN_KEYS, `${path}.lean`),
    rust: parseCounts(rust, RUST_KEYS, `${path}.rust`),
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
