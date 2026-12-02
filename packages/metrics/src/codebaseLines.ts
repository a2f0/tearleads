import { readFile } from "node:fs/promises";
import type { LineStats } from "./tokeiParser";

export const CODEBASE_LINES_SCHEMA_VERSION = 2 as const;

/** Compact per-module/per-language tuple: [sourceFiles, sourceCode, testFiles, testCode]. */
export type SplitCounts = readonly [number, number, number, number];

export interface CodebaseDaySnapshot {
  readonly date: string;
  readonly revision: string;
  readonly source: LineStats;
  readonly test: LineStats;
  readonly generated?: LineStats;
  readonly modules: Readonly<Record<string, SplitCounts>>;
  readonly languages: Readonly<Record<string, SplitCounts>>;
}

export interface CodeTotals {
  readonly source: LineStats;
  readonly test: LineStats;
}

const CLEANUP_PASS_KINDS = ["deslop", "greenfield"] as const;
export type CleanupPassKind = (typeof CLEANUP_PASS_KINDS)[number];

/**
 * One merged cleanup pull request (a `deslopify-refactor`, `deslop-campaign`,
 * or `greenfield-reset` pass from `refactor`, `cleanup`, or `test`), measured
 * at its first parent (`before`) and at its squash commit on main (`after`).
 */
export interface CleanupPass {
  readonly kind: CleanupPassKind;
  readonly pr: number;
  readonly date: string;
  readonly revision: string;
  readonly parent: string;
  readonly subject: string;
  readonly before: CodeTotals;
  readonly after: CodeTotals;
  readonly agent?: string;
  readonly effort?: string;
}

export interface CodebaseLinesHistory {
  readonly schemaVersion: typeof CODEBASE_LINES_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly tokeiVersion?: string;
  readonly days: readonly CodebaseDaySnapshot[];
  readonly cleanupPasses: readonly CleanupPass[];
}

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

function requireIsoDate(record: Record<string, unknown>, path: string): string {
  const date = requireString(record, "date", path);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) {
    throw new Error(`Invalid ISO date at ${path}.date: ${date}`);
  }
  return date;
}

function requireNonNegativeInt(value: unknown, path: string): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    !Number.isFinite(value)
  ) {
    throw new Error(`Expected non-negative integer at ${path}`);
  }
  return value;
}

function parseLineStats(value: unknown, path: string): LineStats {
  if (!isRecord(value)) {
    throw new Error(`Expected object at ${path}`);
  }
  const { files, blank, comment, code } = value;
  return {
    files: requireNonNegativeInt(files, `${path}.files`),
    blank: requireNonNegativeInt(blank, `${path}.blank`),
    comment: requireNonNegativeInt(comment, `${path}.comment`),
    code: requireNonNegativeInt(code, `${path}.code`),
  };
}

function parseSplitCounts(value: unknown, path: string): SplitCounts {
  if (!Array.isArray(value) || value.length !== 4) {
    throw new Error(`Expected 4-number tuple at ${path}`);
  }
  return [
    requireNonNegativeInt(value[0], `${path}[0]`),
    requireNonNegativeInt(value[1], `${path}[1]`),
    requireNonNegativeInt(value[2], `${path}[2]`),
    requireNonNegativeInt(value[3], `${path}[3]`),
  ];
}

function parseSplitMap(
  value: unknown,
  path: string,
): Record<string, SplitCounts> {
  if (!isRecord(value)) {
    throw new Error(`Expected object map at ${path}`);
  }
  const output: Record<string, SplitCounts> = {};
  for (const [key, entry] of Object.entries(value)) {
    output[key] = parseSplitCounts(entry, `${path}.${key}`);
  }
  return output;
}

function parseDaySnapshot(value: unknown, index: number): CodebaseDaySnapshot {
  const path = `days[${index}]`;
  if (!isRecord(value)) {
    throw new Error(`Expected object at ${path}`);
  }
  const { source, test, generated, modules, languages } = value;
  return {
    date: requireIsoDate(value, path),
    revision: requireString(value, "revision", path),
    source: parseLineStats(source, `${path}.source`),
    test: parseLineStats(test, `${path}.test`),
    ...(generated !== undefined
      ? { generated: parseLineStats(generated, `${path}.generated`) }
      : {}),
    modules: parseSplitMap(modules, `${path}.modules`),
    languages: parseSplitMap(languages, `${path}.languages`),
  };
}

function parseCodeTotals(value: unknown, path: string): CodeTotals {
  if (!isRecord(value)) {
    throw new Error(`Expected object at ${path}`);
  }
  const { source, test } = value;
  return {
    source: parseLineStats(source, `${path}.source`),
    test: parseLineStats(test, `${path}.test`),
  };
}

function parseCleanupPassKind(value: unknown, path: string): CleanupPassKind {
  const kind = CLEANUP_PASS_KINDS.find((candidate) => candidate === value);
  if (!kind) {
    throw new Error(`Unknown cleanup pass kind at ${path}: ${String(value)}`);
  }
  return kind;
}

function optionalNonEmptyString(
  record: Record<string, unknown>,
  key: string,
  path: string,
): string | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Expected non-empty string at ${path}.${key}`);
  }
  return value.trim();
}

function parseCleanupPass(value: unknown, index: number): CleanupPass {
  const path = `cleanupPasses[${index}]`;
  if (!isRecord(value)) {
    throw new Error(`Expected object at ${path}`);
  }
  const { kind, pr: rawPr, before, after } = value;
  const pr = requireNonNegativeInt(rawPr, `${path}.pr`);
  if (pr === 0) {
    throw new Error(`Expected a pull request number at ${path}.pr`);
  }
  const agent = optionalNonEmptyString(value, "agent", path);
  const effort = optionalNonEmptyString(value, "effort", path);
  return {
    kind: parseCleanupPassKind(kind, `${path}.kind`),
    pr,
    date: requireIsoDate(value, path),
    revision: requireString(value, "revision", path),
    parent: requireString(value, "parent", path),
    subject: requireString(value, "subject", path),
    before: parseCodeTotals(before, `${path}.before`),
    after: parseCodeTotals(after, `${path}.after`),
    ...(agent !== undefined ? { agent } : {}),
    ...(effort !== undefined ? { effort } : {}),
  };
}

function parseCodebaseLinesHistory(text: string): CodebaseLinesHistory {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) {
    throw new Error("Expected codebase lines history to be a JSON object.");
  }
  const {
    schemaVersion,
    days: rawDays,
    cleanupPasses: rawPasses,
    tokeiVersion: rawTokeiVersion,
  } = parsed;
  if (schemaVersion !== CODEBASE_LINES_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported codebase lines schemaVersion: ${String(schemaVersion)}`,
    );
  }
  const generatedAt = requireString(parsed, "generatedAt", "root");
  const tokeiVersion =
    typeof rawTokeiVersion === "string" && rawTokeiVersion.length > 0
      ? rawTokeiVersion
      : undefined;
  if (!Array.isArray(rawDays)) {
    throw new Error("Expected array at root.days");
  }
  if (!Array.isArray(rawPasses)) {
    throw new Error("Expected array at root.cleanupPasses");
  }
  const days = rawDays.map((entry, index) => parseDaySnapshot(entry, index));
  const cleanupPasses = rawPasses.map((entry, index) =>
    parseCleanupPass(entry, index),
  );
  return {
    schemaVersion: CODEBASE_LINES_SCHEMA_VERSION,
    generatedAt,
    ...(tokeiVersion ? { tokeiVersion } : {}),
    days,
    cleanupPasses,
  };
}

export async function loadCodebaseLinesHistory(
  filePath: string,
): Promise<CodebaseLinesHistory> {
  const text = await readFile(filePath, "utf8");
  return parseCodebaseLinesHistory(text);
}
