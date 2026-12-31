/**
 * Pure readers for the Code Health daily series. Each takes the text of a
 * committed file (or `git grep -c` output) at one commit and returns its
 * summary, or `null` when that commit's file is absent or unreadable.
 */

import { recordOf } from "./codeHealthReader";
import {
  type DuplicationReading,
  SCHEMA_KEYS,
  type SchemaReading,
  type SourceShapeReading,
  type TestTimingsReading,
} from "./codeHealthTypes";

/** Directories listed in the duplication reading, largest first. */
const DUPLICATION_TOP_DIRECTORIES = 5;

export const DUPLICATION_BASELINE_PATH =
  "scripts/checks/duplicationBaseline.json";
export const SOURCE_SHAPE_BASELINE_PATH =
  "scripts/checks/sourceShapeBaseline.json";
export const SQLITE_REFERENCE_PATH = "generated/database/sqlite.json";
/** The OpenAPI artifact moved from `docs/` to `generated/` in December 2026. */
export const OPENAPI_PATHS = ["generated/openapi.json", "docs/openapi.json"];

/** `git grep -E` patterns; each counts lines that open one test. */
export const BUN_TEST_CASE_PATTERN =
  "^[[:space:]]*(test|it)(\\.(only|skip|todo|if|skipIf|todoIf|failing|each|concurrent|serial))?[[:space:]]*\\(";
export const PLAYWRIGHT_TEST_PATTERN =
  "^[[:space:]]*test(\\.(only|skip|fixme|fail|slow))?[[:space:]]*\\(";
export const RUST_TEST_PATTERN = "^[[:space:]]*#\\[(tokio::)?test(\\]|\\()";

const BUN_TEST_FILE = /\.test\.(?:ts|tsx|js|mjs)$/u;
const PLAYWRIGHT_SPEC_FILE = /\.spec\.(?:ts|tsx)$/u;
const TEST_TIMINGS_FILE = /(?:^|\/)test-timings\.json$/u;
const DRIZZLE_SNAPSHOT = /^(.*\/)?drizzle\/meta\/(\d+)_snapshot\.json$/u;
const DRIZZLE_MIGRATION = /^(.*\/)?drizzle\/\d+_[^/]+\.sql$/u;

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? { ...value }
      : null;
  } catch {
    return null;
  }
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? { ...value }
    : null;
}

/** Reads one key of a JSON object; `undefined` for anything else. */
function field(value: unknown, key: string): unknown {
  return asObject(value)?.[key];
}

function countOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0;
}

export function summarizeDuplicationBaseline(
  text: string,
): DuplicationReading | null {
  const root = parseObject(text);
  if (!root) return null;
  const { threshold, directories: rawDirectories } = root;
  const directories = asObject(rawDirectories);
  if (!directories) return null;
  const entries = Object.entries(directories).map(([directory, lines]) => ({
    directory,
    lines: countOf(lines),
  }));
  entries.sort(
    (a, b) =>
      b.lines - a.lines ||
      (a.directory < b.directory ? -1 : a.directory > b.directory ? 1 : 0),
  );
  return {
    threshold: countOf(threshold),
    directories: entries.length,
    totalLines: entries.reduce((sum, entry) => sum + entry.lines, 0),
    top: entries.slice(0, DUPLICATION_TOP_DIRECTORIES),
  };
}

function sumNumbers(value: unknown): number {
  const record = asObject(value);
  if (!record) return countOf(value);
  return Object.values(record).reduce<number>(
    (sum, entry) => sum + sumNumbers(entry),
    0,
  );
}

export function summarizeSourceShapeBaseline(
  text: string,
): SourceShapeReading | null {
  const root = parseObject(text);
  if (!root) return null;
  const fileSizes = asObject(field(root, "fileSizes")) ?? {};
  const suppressions = asObject(field(root, "suppressions")) ?? {};
  const barrels = asObject(field(root, "approvedStarExports")) ?? {};
  return {
    overLimitFiles: Object.keys(fileSizes).length,
    suppressionFiles: Object.keys(suppressions).length,
    suppressions: sumNumbers(suppressions),
    approvedBarrels: Object.keys(barrels).length,
    approvedStarExports: Object.values(barrels).reduce<number>(
      (sum, list) => sum + (Array.isArray(list) ? list.length : 0),
      0,
    ),
  };
}

export interface PostgresSchemaSource {
  readonly snapshotPath: string;
  readonly migrations: number;
}

interface DrizzleFolder {
  snapshot: string;
  id: number;
  migrations: number;
}

/** Newest snapshot and migration count of each `<dir>/drizzle/` folder. */
function drizzleFolders(paths: readonly string[]): Map<string, DrizzleFolder> {
  const folders = new Map<string, DrizzleFolder>();
  const folder = (prefix: string | undefined): DrizzleFolder => {
    const key = prefix ?? "";
    const entry = folders.get(key) ?? { snapshot: "", id: -1, migrations: 0 };
    folders.set(key, entry);
    return entry;
  };
  for (const path of paths) {
    const snapshot = DRIZZLE_SNAPSHOT.exec(path);
    const migration = snapshot ? null : DRIZZLE_MIGRATION.exec(path);
    if (snapshot) {
      const entry = folder(snapshot[1]);
      const id = Number(snapshot[2]);
      if (id > entry.id) Object.assign(entry, { snapshot: path, id });
    } else if (migration) {
      folder(migration[1]).migrations += 1;
    }
  }
  return folders;
}

/**
 * Picks the Drizzle Postgres migration folder (`<dir>/drizzle/`, never
 * `drizzle-sqlite/`) with the most migrations and returns its newest
 * snapshot, or `null` before Drizzle migrations existed.
 */
export function selectPostgresSchemaSource(
  paths: readonly string[],
): PostgresSchemaSource | null {
  let best: PostgresSchemaSource | null = null;
  for (const entry of drizzleFolders(paths).values()) {
    if (entry.snapshot === "") continue;
    if (!best || entry.migrations > best.migrations) {
      best = { snapshotPath: entry.snapshot, migrations: entry.migrations };
    }
  }
  return best;
}

/** Tables and indexes in a Drizzle Postgres snapshot. */
export function summarizePostgresSnapshot(
  text: string,
): { readonly tables: number; readonly indexes: number } | null {
  const root = parseObject(text);
  const tables = asObject(field(root, "tables"));
  const dialect = field(root, "dialect");
  if (!tables || (dialect !== "postgresql" && dialect !== "pg")) return null;
  const indexes = Object.values(tables).reduce<number>(
    (sum, table) =>
      sum + Object.keys(asObject(field(table, "indexes")) ?? {}).length,
    0,
  );
  return { tables: Object.keys(tables).length, indexes };
}

/** Tables and migrations in `generated/database/sqlite.json`. */
export function summarizeSqliteReference(
  text: string,
): { readonly tables: number; readonly migrations: number } | null {
  const root = parseObject(text);
  const tables = field(root, "tables");
  const migrations = field(root, "migrations");
  if (!Array.isArray(tables) || !Array.isArray(migrations)) return null;
  return {
    tables: tables.filter((table) => field(table, "kind") === "table").length,
    migrations: migrations.length,
  };
}

const HTTP_METHODS = new Set([
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
]);
const COMPOSITES = ["allOf", "oneOf", "anyOf", "prefixItems"];

type Components = Readonly<Record<string, unknown>>;

interface CountResult {
  readonly count: number;
  readonly cyclic: boolean;
}

function countParts(
  schema: Readonly<Record<string, unknown>>,
  components: Components,
  refs: ReadonlySet<string>,
  memo: Map<string, number>,
): CountResult {
  const parts = [field(schema, "items"), field(schema, "additionalProperties")];
  for (const key of COMPOSITES) {
    const list = schema[key];
    if (Array.isArray(list)) parts.push(...list);
  }
  let count = 0;
  let cyclic = false;
  for (const part of parts) {
    const next = countSchemaFields(part, components, refs, memo);
    count += next.count;
    cyclic ||= next.cyclic;
  }
  return { count, cyclic };
}

/** Properties in one schema; a recursive `$ref` stops at its second visit on a path. */
function countSchemaFields(
  schemaValue: unknown,
  components: Components,
  refs: ReadonlySet<string>,
  memo: Map<string, number>,
): CountResult {
  const schema = asObject(schemaValue);
  if (!schema) return { count: 0, cyclic: false };
  const ref = field(schema, "$ref");
  if (typeof ref === "string") {
    if (refs.has(ref)) return { count: 0, cyclic: true };
    const cached = memo.get(ref);
    if (cached !== undefined) return { count: cached, cyclic: false };
    const name = ref.replace(/^#\/components\/schemas\//u, "");
    const next = countSchemaFields(
      components[name],
      components,
      new Set([...refs, ref]),
      memo,
    );
    if (!next.cyclic) memo.set(ref, next.count);
    return next;
  }
  const base = countParts(schema, components, refs, memo);
  let count = base.count;
  let cyclic = base.cyclic;
  for (const property of Object.values(
    asObject(field(schema, "properties")) ?? {},
  )) {
    const next = countSchemaFields(property, components, refs, memo);
    count += 1 + next.count;
    cyclic ||= next.cyclic;
  }
  return { count, cyclic };
}

/** Every response body schema of every operation. */
function responseSchemas(document: unknown): unknown[] {
  const operations = Object.values(asObject(field(document, "paths")) ?? {})
    .flatMap((item) => Object.entries(asObject(item) ?? {}))
    .filter(([method]) => HTTP_METHODS.has(method));
  return operations.flatMap(([, operation]) =>
    Object.values(asObject(field(operation, "responses")) ?? {}).flatMap(
      (response) =>
        Object.values(asObject(field(response, "content")) ?? {}).map((media) =>
          field(media, "schema"),
        ),
    ),
  );
}

/**
 * Counts the response fields an OpenAPI document publishes: every property
 * in every operation's response schemas, expanding `$ref`s wherever they are
 * used, so the count does not change when inline schemas become named
 * components.
 */
export function countOpenApiResponseFields(document: unknown): number {
  const components =
    asObject(field(field(document, "components"), "schemas")) ?? {};
  const memo = new Map<string, number>();
  return responseSchemas(document).reduce<number>(
    (sum, schema) =>
      sum + countSchemaFields(schema, components, new Set(), memo).count,
    0,
  );
}

export function summarizeOpenApi(text: string): {
  readonly operations: number;
  readonly schemas: number;
  readonly responseFields: number;
} | null {
  const root = parseObject(text);
  const paths = asObject(field(root, "paths"));
  if (!root || !paths) return null;
  const operations = Object.values(paths).reduce<number>(
    (sum, item) =>
      sum +
      Object.keys(asObject(item) ?? {}).filter((key) => HTTP_METHODS.has(key))
        .length,
    0,
  );
  const schemas = asObject(field(field(root, "components"), "schemas")) ?? {};
  return {
    operations,
    schemas: Object.keys(schemas).length,
    responseFields: countOpenApiResponseFields(root),
  };
}

export const EMPTY_SCHEMA_READING: SchemaReading = recordOf(
  SCHEMA_KEYS,
  () => null,
);

/** Nearest-rank percentile of ascending `sorted` values. */
export function nearestRank(
  sorted: readonly number[],
  percentile: number,
): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((percentile / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] ?? 0;
}

/**
 * Combines every committed `test-timings.json` (`{ version: 1, files: {
 * path: ms } }`): total milliseconds, and the 95th-percentile and slowest
 * file. Unreadable tables are skipped; `null` when none remain.
 */
export function summarizeTestTimings(
  texts: readonly string[],
): TestTimingsReading | null {
  const durations: number[] = [];
  let tables = 0;
  for (const text of texts) {
    const files = asObject(field(parseObject(text), "files"));
    if (!files) continue;
    tables += 1;
    for (const ms of Object.values(files)) {
      if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) {
        durations.push(ms);
      }
    }
  }
  if (tables === 0) return null;
  durations.sort((a, b) => a - b);
  return {
    files: durations.length,
    totalMs: Math.round(durations.reduce((sum, ms) => sum + ms, 0)),
    p95FileMs: Math.round(nearestRank(durations, 95)),
    slowestFileMs: Math.round(durations.at(-1) ?? 0),
  };
}

/** Sums the per-file counts of `git grep -c` output (`[rev:]path:count`). */
export function sumGrepCounts(output: string): number {
  let total = 0;
  for (const line of output.split("\n")) {
    const count = Number(line.slice(line.lastIndexOf(":") + 1));
    if (line.includes(":") && Number.isSafeInteger(count)) total += count;
  }
  return total;
}

export interface TestFileInventory {
  readonly bunTestFiles: readonly string[];
  readonly playwrightSpecs: readonly string[];
  readonly testTimings: readonly string[];
}

/** Sorts tracked paths into Bun test files, Playwright specs, and timing tables. */
export function classifyTestFiles(paths: readonly string[]): TestFileInventory {
  return {
    bunTestFiles: paths.filter((path) => BUN_TEST_FILE.test(path)),
    playwrightSpecs: paths.filter((path) => PLAYWRIGHT_SPEC_FILE.test(path)),
    testTimings: paths.filter((path) => TEST_TIMINGS_FILE.test(path)),
  };
}
