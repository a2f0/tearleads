/**
 * Pure parser for `tokei --output json --sort code --files` output.
 * Mirrors the exact test-file and module classification rules of
 * `scripts/checks/countLines.ts`.
 */

export interface LineStats {
  readonly files: number;
  readonly blank: number;
  readonly comment: number;
  readonly code: number;
}

export interface SplitLineStats {
  readonly source: LineStats;
  readonly test: LineStats;
}

export interface ParsedTokeiSummary {
  readonly source: LineStats;
  readonly test: LineStats;
  readonly modules: Readonly<Record<string, SplitLineStats>>;
  readonly languages: Readonly<Record<string, SplitLineStats>>;
}

interface FileStats extends LineStats {
  readonly language: string;
  readonly name: string;
}

const TEST_DIR_SEGMENTS = new Set(["__tests__", "e2e", "test", "tests"]);
const TEST_FILE_PATTERN = /(?:^|\.)(?:bench|spec|test)\.[^.]+$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function emptyLineStats(): LineStats {
  return { files: 0, blank: 0, comment: 0, code: 0 };
}

function addLineStats(left: LineStats, right: LineStats): LineStats {
  return {
    files: left.files + right.files,
    blank: left.blank + right.blank,
    comment: left.comment + right.comment,
    code: left.code + right.code,
  };
}

export function isTestFilePath(filePath: string): boolean {
  const normalizedPath = filePath.replaceAll("\\", "/");
  const pathSegments = normalizedPath.split("/");
  const basename = pathSegments.at(-1) ?? normalizedPath;
  return (
    pathSegments.some((segment) => TEST_DIR_SEGMENTS.has(segment)) ||
    TEST_FILE_PATTERN.test(basename)
  );
}

export function moduleNameForFile(filePath: string, rootDir: string): string {
  const normalizedPath = filePath.replaceAll("\\", "/").replace(/^\.\//u, "");
  const normalizedRoot = rootDir.replaceAll("\\", "/").replace(/\/+$/u, "");
  const relativePath = normalizedPath.startsWith(`${normalizedRoot}/`)
    ? normalizedPath.slice(normalizedRoot.length + 1)
    : normalizedPath;
  const [firstSegment, secondSegment] = relativePath.split("/");
  if (firstSegment === "packages" && secondSegment) {
    return `packages/${secondSegment}`;
  }
  return secondSegment ? (firstSegment ?? "(root)") : "(root)";
}

function readFiniteStat(stats: unknown, key: string): number {
  if (!isRecord(stats)) return 0;
  const value = stats[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function readFileStats(language: string, report: unknown): FileStats | null {
  if (!isRecord(report)) return null;
  const { name, stats } = report;
  if (typeof name !== "string") return null;
  return {
    language,
    name,
    files: 1,
    blank: readFiniteStat(stats, "blanks"),
    comment: readFiniteStat(stats, "comments"),
    code: readFiniteStat(stats, "code"),
  };
}

function collectLanguageFiles(language: string, entry: unknown): FileStats[] {
  if (!isRecord(entry)) return [];
  const { reports } = entry;
  if (!Array.isArray(reports)) return [];
  const files: FileStats[] = [];
  for (const report of reports) {
    const parsed = readFileStats(language, report);
    if (parsed) files.push(parsed);
  }
  return files;
}

function sortSplitRecord(
  entries: Map<string, SplitLineStats>,
): Record<string, SplitLineStats> {
  const sorted = [...entries.entries()].sort(
    ([leftName, left], [rightName, right]) =>
      right.source.code +
        right.test.code -
        (left.source.code + left.test.code) ||
      (leftName < rightName ? -1 : leftName > rightName ? 1 : 0),
  );
  return Object.fromEntries(sorted);
}

function addSplit(
  map: Map<string, SplitLineStats>,
  key: string,
  file: FileStats,
  isTest: boolean,
): void {
  const current = map.get(key) ?? {
    source: emptyLineStats(),
    test: emptyLineStats(),
  };
  map.set(
    key,
    isTest
      ? { source: current.source, test: addLineStats(current.test, file) }
      : { source: addLineStats(current.source, file), test: current.test },
  );
}

export function summarizeTokeiOutput(
  jsonText: string,
  rootDir: string,
): ParsedTokeiSummary {
  const parsed: unknown = JSON.parse(jsonText);
  if (!isRecord(parsed)) {
    throw new Error("Expected tokei JSON output to be an object.");
  }

  let source = emptyLineStats();
  let test = emptyLineStats();
  const modules = new Map<string, SplitLineStats>();
  const languages = new Map<string, SplitLineStats>();

  for (const [language, entry] of Object.entries(parsed)) {
    if (language === "Total") continue;
    for (const file of collectLanguageFiles(language, entry)) {
      const testFile = isTestFilePath(file.name);
      if (testFile) {
        test = addLineStats(test, file);
      } else {
        source = addLineStats(source, file);
      }
      addSplit(modules, moduleNameForFile(file.name, rootDir), file, testFile);
      addSplit(languages, language, file, testFile);
    }
  }

  return {
    source,
    test,
    modules: sortSplitRecord(modules),
    languages: sortSplitRecord(languages),
  };
}
