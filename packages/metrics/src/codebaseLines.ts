import { readFile } from "node:fs/promises";
import type { LineStats } from "./tokeiParser";

export const CODEBASE_LINES_SCHEMA_VERSION = 1 as const;

/** Compact per-module/per-language tuple: [sourceFiles, sourceCode, testFiles, testCode]. */
export type SplitCounts = readonly [number, number, number, number];

export interface CodebaseDaySnapshot {
  readonly date: string;
  readonly revision: string;
  readonly source: LineStats;
  readonly test: LineStats;
  readonly modules: Readonly<Record<string, SplitCounts>>;
  readonly languages: Readonly<Record<string, SplitCounts>>;
}

export interface CodebaseLinesHistory {
  readonly schemaVersion: typeof CODEBASE_LINES_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly tokeiVersion?: string;
  readonly days: readonly CodebaseDaySnapshot[];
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
  const date = requireString(value, "date", path);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) {
    throw new Error(`Invalid ISO date at ${path}.date: ${date}`);
  }
  const { source, test, modules, languages } = value;
  return {
    date,
    revision: requireString(value, "revision", path),
    source: parseLineStats(source, `${path}.source`),
    test: parseLineStats(test, `${path}.test`),
    modules: parseSplitMap(modules, `${path}.modules`),
    languages: parseSplitMap(languages, `${path}.languages`),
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
  const days = rawDays.map((entry, index) => parseDaySnapshot(entry, index));
  return {
    schemaVersion: CODEBASE_LINES_SCHEMA_VERSION,
    generatedAt,
    ...(tokeiVersion ? { tokeiVersion } : {}),
    days,
  };
}

export async function loadCodebaseLinesHistory(
  filePath: string,
): Promise<CodebaseLinesHistory> {
  const text = await readFile(filePath, "utf8");
  return parseCodebaseLinesHistory(text);
}
