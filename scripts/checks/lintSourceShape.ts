import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { checkArguments, requireGitRoot } from "../lib/checkRoot";
import { countRustTooManyArguments } from "./rustSourceScan";
import {
  cfgTestModuleStems,
  countRustNonWireValueParams,
  isRustNonWireValueCheckedFile,
} from "./rustValueParamScan";
import {
  type FileSizeBudget,
  parseSourceShapeBaseline,
  type SuppressionCounts,
  suppressionKinds,
} from "./sourceShapeBaseline";
import {
  managedSkillsManifestPath,
  sourceShapeSnapshot,
} from "./sourceShapeSnapshot";

const lineLimit = 500;
const byteLimit = 20_000;
// Prose, link markup, and tables make Markdown byte-heavy for its line count,
// so documents get a larger byte budget under the same line limit.
const markdownByteLimit = 40_000;
// Rust files carry verbose imports, doc comments (`missing_docs`), and rustfmt
// wrapping, so production `.rs` files get a slightly wider byte ceiling while
// keeping the 500-line cap; Rust test and fixture files get higher limits so
// `lint:source-shape` stops driving artificial `*_part2_tests.rs` splits.
const rustByteLimit = 25_000;
const rustTestLineLimit = 800;
const rustTestByteLimit = 36_000;
// Cap direct non-excluded tracked files per directory so folders split into
// focused feature modules instead of accumulating flat grab-bags.
const directoryFileLimit = 60;

// Older pre-commit hooks invoke plain --staged. Preserve Git's temporary
// partial-commit index only when it belongs to this worktree's Git directory.
function selection() {
  const { TEARLEADS_GIT_HOOK } = process.env;
  if (
    TEARLEADS_GIT_HOOK === "1" &&
    ["--range", "--staged"].includes(process.argv[2] ?? "")
  )
    return { root: process.cwd(), args: process.argv.slice(2) };
  const indexVariable = "GIT_INDEX_FILE";
  const candidate = process.env[indexVariable];
  const selected = checkArguments();
  requireGitRoot(selected.root);
  if (
    selected.args[0] === "--staged" &&
    candidate &&
    realpathSync(".") === selected.root &&
    existsSync(candidate)
  ) {
    const gitDir = execFileSync(
      "git",
      ["-C", selected.root, "rev-parse", "--absolute-git-dir"],
      { encoding: "utf8" },
    ).replace(/\n$/, "");
    const index = realpathSync(resolve(candidate));
    if (dirname(index) === realpathSync(gitDir))
      process.env[indexVariable] = index;
  }
  return selected;
}
const { root, args } = selection();
process.chdir(root);
const snapshot = sourceShapeSnapshot(args);
const baselineBuffer = snapshot.read("scripts/checks/sourceShapeBaseline.json");
if (!baselineBuffer)
  throw new Error(
    "Missing scripts/checks/sourceShapeBaseline.json in selected snapshot",
  );
const sourceShapeBaseline = parseSourceShapeBaseline(
  baselineBuffer.toString("utf8"),
);

const zeroSuppressions: SuppressionCounts = {
  biomeIgnore: 0,
  rustTooManyArguments: 0,
  todo: 0,
  tsExpectError: 0,
  tsIgnore: 0,
};

const suppressionBaseline = sourceShapeBaseline.suppressions;
const approvedStarExports = sourceShapeBaseline.approvedStarExports;
const directoryFileCountBaseline = sourceShapeBaseline.directoryFileCounts;
const fileSizeBaseline = sourceShapeBaseline.fileSizes;
const rustNonWireValueParamBaseline =
  sourceShapeBaseline.rustNonWireValueParams;

const scanExtensions = new Set([
  ".astro",
  ".cjs",
  ".css",
  ".html",
  ".js",
  ".json",
  ".jsonc",
  ".jsx",
  ".md",
  ".mjs",
  ".mts",
  ".rs",
  ".sh",
  ".ts",
  ".tsx",
]);

const ignoredPathPatterns = [
  /^bun\.lock$/,
  /^mise\.lock$/,
  /^packages\/core\/Cargo\.lock$/,
  /^\.codex\//,
  /^\.serena\//,
  /^\.turbo\//,
  /^dist\//,
  /^build\//,
  /^node_modules\//,
  /^pkg\//,
  /^packages\/[^/]+\/\.turbo\//,
  /^packages\/[^/]+\/dist\//,
  /^packages\/[^/]+\/build\//,
  /^packages\/[^/]+\/pkg\//,
  /^packages\/[^/]+\/target\//,
  /^packages\/[^/]+\/test-results\//,
  /^packages\/api-shared\/drizzle\/[^/]+\.sql$/,
  /^packages\/api-shared\/drizzle\/meta\/[^/]+\.json$/,
  /^packages\/website\/\.astro\//,
  // Generated or tool-owned files, each kept current by its own generator or
  // drift check rather than edited by hand.
  // generated/ holds checked-in artifacts: the OpenAPI spec and the schema
  // references (`bun run generate:openapi`, `generate:database-reference`).
  /^generated\//,
  /^packages\/validators\/src\/operation\/generatedOpenApi\.ts$/,
  /^packages\/core\/src\/generated\//,
  /^formal\/lean\/vectors\/[^/]+\.json$/,
  // Keying vectors, recorded by packages/crypto's keyingVectors.testFixtures.ts
  // (`KEYING_VECTORS=record`) and held current by the tests that record them.
  /^packages\/core\/crates\/tearleads-core\/src\/keying\/vectors\/.+\.jsonl$/,
  // Group commits that the client SDK's TypeScript builders signed before the
  // engine replaced them, authored again by tearleads-engine's tests.
  /^packages\/core\/crates\/tearleads-engine\/src\/admin\/vectors\/.+\.jsonl$/,
  // `bun run generate:test-timings` rewrites these Bun --timings tables.
  /^packages\/[^/]+\/test-timings\.json$/,
  // `bun run perf:epoch` generates structured performance snapshots and trend views.
  /^packages\/performance\/results\/epoch-\d+\//,
  // `bun run perf:rust-core --record` generates Rust/WASM vs JS crypto benchmark history.
  /^packages\/performance\/results\/rust-core\/benchmarks\.json$/,
  // `bun run perf:engine-worker` generates cross-browser engine-worker benchmark reports.
  /^packages\/performance\/results\/engine-worker\/.+\.json$/,
  // `bun run metrics:lines` generates historic daily codebase line counts via tokei.
  /^packages\/metrics\/data\/codebaseLines\.json$/,
  // `bun run metrics:lines` (or `metrics:api`) records daily API endpoints.
  /^packages\/metrics\/data\/apiSurface\.json$/,
  // `bun run metrics:health` records daily and sampled code health readings.
  /^packages\/metrics\/data\/codeHealth\.json$/,
  // `bun run metrics:lines` (or `metrics:formal`) records the daily formal verification surface.
  /^packages\/metrics\/data\/formalVerification\.json$/,
  /^packages\/app-capacitor\/ios\/App\/App\.xcodeproj\/project\.pbxproj$/,
  /^playwright-report\//,
  /^scripts\/checks\/lintSourceShape\.ts$/,
  /^scripts\/checks\/sourceShapeBaseline\.json$/,
  // `bun run lint:duplication -- --apply` records per-directory duplicated lines.
  /^scripts\/checks\/duplicationBaseline\.json$/,
  /^test-results\//,
  /\.min\.js$/,
  /\.map$/,
];

interface Violation {
  readonly detail: string;
  readonly filePath: string;
}

function extensionOf(filePath: string): string {
  const match = /\.[^.]+$/.exec(filePath);
  return match?.[0] ?? "";
}

// Skills agent-tool manages are copied verbatim from upstream and checked by
// `agents:check`; this repository cannot change their shape.
function managedSkillPaths(): ReadonlySet<string> {
  const manifest = snapshot.read(managedSkillsManifestPath);
  if (!manifest) return new Set();
  const parsed: unknown = JSON.parse(manifest.toString("utf8"));
  const files =
    typeof parsed === "object" && parsed !== null && "files" in parsed
      ? parsed.files
      : undefined;
  return new Set(
    typeof files === "object" && files !== null ? Object.keys(files) : [],
  );
}

const managedSkills = managedSkillPaths();

function isExcluded(filePath: string): boolean {
  return (
    managedSkills.has(filePath) ||
    ignoredPathPatterns.some((pattern) => pattern.test(filePath))
  );
}

function shouldScan(filePath: string): boolean {
  return scanExtensions.has(extensionOf(filePath)) && !isExcluded(filePath);
}

function shouldCheckFileSize(filePath: string): boolean {
  return !isExcluded(filePath);
}

const engineModRootPattern =
  /^packages\/core\/crates\/tearleads-engine\/src\/(?:sync|admin)(?:\/|$)/;
const cfgTestStemsCache = new Map<string, ReadonlySet<string>>();

function cfgTestStemsInDir(dir: string): ReadonlySet<string> {
  const cached = cfgTestStemsCache.get(dir);
  if (cached) return cached;
  const modBuffer = snapshot.read(`${dir}/mod.rs`);
  const stems = modBuffer
    ? cfgTestModuleStems(modBuffer.toString("utf8"))
    : new Set<string>();
  cfgTestStemsCache.set(dir, stems);
  return stems;
}

function isCfgTestModuleFile(filePath: string): boolean {
  let cursor = filePath;
  while (engineModRootPattern.test(cursor)) {
    const slash = cursor.lastIndexOf("/");
    if (slash < 0) break;
    const dir = cursor.slice(0, slash);
    const base = cursor.slice(slash + 1);
    const stem = base.endsWith(".rs") ? base.slice(0, -3) : base;
    if (stem !== "mod" && cfgTestStemsInDir(dir).has(stem)) {
      return true;
    }
    cursor = dir;
  }
  return false;
}

function shouldCheckRustNonWireValueParams(filePath: string): boolean {
  return (
    shouldScan(filePath) &&
    !isRustTestFile(filePath) &&
    isRustNonWireValueCheckedFile(filePath) &&
    !isCfgTestModuleFile(filePath)
  );
}

function countMatches(source: string, pattern: RegExp): number {
  if (!pattern.global) {
    throw new Error(
      `RegExp pattern must have the global ('g') flag set: ${pattern.source}`,
    );
  }

  let count = 0;
  pattern.lastIndex = 0;

  while (pattern.exec(source)) {
    count += 1;
  }

  return count;
}

function fileSizeOf(buffer: Buffer): FileSizeBudget {
  return {
    bytes: buffer.byteLength,
    lines: countMatches(buffer.toString("utf8"), /\n/g),
  };
}

const rustTestFilePattern =
  /(?:^|\/)(?:tests\/|(?:tests?|fixtures?)\.rs$|tests?_[^/]+\.rs$|[^/]+_(?:tests?|fixtures?|test_helpers)\.rs$|[^/]+_fixture_[^/]+\.rs$)/;

function isRustTestFile(filePath: string): boolean {
  return extensionOf(filePath) === ".rs" && rustTestFilePattern.test(filePath);
}

function defaultBudgetFor(filePath: string): FileSizeBudget {
  const ext = extensionOf(filePath);
  if (ext === ".md") {
    return { bytes: markdownByteLimit, lines: lineLimit };
  }
  if (ext === ".rs") {
    return isRustTestFile(filePath)
      ? { bytes: rustTestByteLimit, lines: rustTestLineLimit }
      : { bytes: rustByteLimit, lines: lineLimit };
  }
  return { bytes: byteLimit, lines: lineLimit };
}

function isOverBudget(size: FileSizeBudget, budget: FileSizeBudget): boolean {
  return size.lines > budget.lines || size.bytes > budget.bytes;
}

function formatFileSize(size: FileSizeBudget): string {
  return `${size.lines} lines/${size.bytes} bytes`;
}

function findFileSizeViolations(
  filePath: string,
  size: FileSizeBudget,
): Violation[] {
  const baselineBudget = fileSizeBaseline[filePath];
  const defaultBudget = defaultBudgetFor(filePath);

  if (baselineBudget) {
    if (!isOverBudget(size, defaultBudget)) {
      return [
        {
          detail: `file size baseline is no longer needed; current size is ${formatFileSize(size)} under the default ${formatFileSize(defaultBudget)} budget`,
          filePath,
        },
      ];
    }

    if (isOverBudget(size, baselineBudget)) {
      return [
        {
          detail: `file size is ${formatFileSize(size)} but baseline allows ${formatFileSize(baselineBudget)}`,
          filePath,
        },
      ];
    }

    // Allowances ratchet: slack left by a shrinking file would let it regrow
    // without review, so the allowance must match the current size exactly.
    return isOverBudget(baselineBudget, size)
      ? [
          {
            detail: `file size baseline is stale; current size is ${formatFileSize(size)} but baseline allows ${formatFileSize(baselineBudget)}; lower it to the current size`,
            filePath,
          },
        ]
      : [];
  }

  return isOverBudget(size, defaultBudget)
    ? [
        {
          detail: `file size is ${formatFileSize(size)} but default budget allows ${formatFileSize(defaultBudget)}`,
          filePath,
        },
      ]
    : [];
}

function fileSizeViolations(): Violation[] {
  const files = snapshot.files;
  const scannedFiles = new Set(files);
  const violations = files.flatMap((filePath) => {
    const buffer = snapshot.read(filePath);
    if (!buffer) {
      return fileSizeBaseline[filePath]
        ? [
            {
              detail: "file size baseline refers to a missing file; remove it",
              filePath,
            },
          ]
        : [];
    }

    if (!shouldCheckFileSize(filePath)) {
      return [];
    }

    if (buffer.includes(0)) {
      return [];
    }

    return findFileSizeViolations(filePath, fileSizeOf(buffer));
  });

  if (snapshot.full) {
    for (const filePath of Object.keys(fileSizeBaseline)) {
      if (!scannedFiles.has(filePath)) {
        violations.push({
          detail:
            "file size baseline refers to a file that is no longer tracked; remove it",
          filePath,
        });
      }
    }
  }

  return violations;
}

function suppressionCounts(
  filePath: string,
  source: string,
): SuppressionCounts {
  if (extensionOf(filePath) === ".rs") {
    return {
      biomeIgnore: 0,
      rustTooManyArguments: countRustTooManyArguments(source),
      // In Rust, `#` starts attributes and raw strings rather than comments.
      todo: countMatches(source, /(?:\/\/|\/\*)[^\n]*\bTODO\b/g),
      tsExpectError: 0,
      tsIgnore: 0,
    };
  }
  return {
    biomeIgnore: countMatches(source, /(?:\/\/|\/\*)\s*biome-ignore\b/g),
    rustTooManyArguments: 0,
    todo: countMatches(source, /(?:\/\/|#|\/\*)[^\n]*\bTODO\b/g),
    tsExpectError: countMatches(source, /(?:\/\/|\/\*)\s*@ts-expect-error\b/g),
    tsIgnore: countMatches(source, /(?:\/\/|\/\*)\s*@ts-ignore\b/g),
  };
}

function exactCountViolation(
  filePath: string,
  label: string,
  current: number,
  allowed: number,
): Violation | null {
  if (current === allowed) return null;
  return {
    filePath,
    detail:
      current > allowed
        ? `${label} count is ${current} but baseline allows ${allowed}`
        : `${label} allowance is stale: current count is ${current} but baseline allows ${allowed}; reduce or remove it`,
  };
}

function findSuppressionViolations(
  filePath: string,
  source: string,
): Violation[] {
  const current = suppressionCounts(filePath, source);
  const allowed = {
    ...zeroSuppressions,
    ...suppressionBaseline[filePath as keyof typeof suppressionBaseline],
  };

  return suppressionKinds.flatMap((kind) => {
    const violation = exactCountViolation(
      filePath,
      kind,
      current[kind],
      allowed[kind],
    );
    return violation ? [violation] : [];
  });
}

function starExportSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const starExportPattern =
    /^\s*export\s+(?:type\s+)?\*\s+(?:as\s+\w+\s+)?from\s+["']([^"']+)["']/gm;
  let match = starExportPattern.exec(source);

  while (match) {
    const [, specifier] = match;
    if (specifier) {
      specifiers.push(specifier);
    }
    match = starExportPattern.exec(source);
  }

  return specifiers;
}

function findStarExportViolations(
  filePath: string,
  source: string,
): Violation[] {
  const approvedSpecifiers = new Set(
    approvedStarExports[filePath as keyof typeof approvedStarExports] ?? [],
  );

  const actualSpecifiers = new Set(starExportSpecifiers(source));
  return [
    ...[...actualSpecifiers].flatMap((specifier) =>
      approvedSpecifiers.has(specifier)
        ? []
        : [
            {
              detail: `unapproved export * from ${JSON.stringify(specifier)}`,
              filePath,
            },
          ],
    ),
    ...[...approvedSpecifiers]
      .filter((specifier) => !actualSpecifiers.has(specifier))
      .map((specifier) => ({
        filePath,
        detail: `approved star export ${JSON.stringify(specifier)} is stale; remove it`,
      })),
  ];
}

function findRustNonWireValueParamViolations(
  filePath: string,
  source: string,
): Violation[] {
  const violation = exactCountViolation(
    filePath,
    "rustNonWireValueParams",
    countRustNonWireValueParams(source),
    rustNonWireValueParamBaseline[filePath] ?? 0,
  );
  return violation ? [violation] : [];
}

const scannedBaselines = [
  [suppressionBaseline, "suppression"],
  [approvedStarExports, "approved star exports"],
  [rustNonWireValueParamBaseline, "rustNonWireValueParams"],
] as const;

function missingBaselineViolationsFor(filePath: string): Violation[] {
  const missing: Violation[] = [];
  for (const [baseline, label] of scannedBaselines) {
    if (filePath in baseline) {
      missing.push({
        detail: `${label} baseline refers to a missing file; remove it`,
        filePath,
      });
    }
  }
  return missing;
}

function untrackedBaselineViolations(
  scannedFiles: ReadonlySet<string>,
): Violation[] {
  const untracked: Violation[] = [];
  for (const [baseline, label] of scannedBaselines) {
    for (const filePath of Object.keys(baseline)) {
      if (!scannedFiles.has(filePath)) {
        untracked.push({
          detail: `${label} baseline refers to a file that is no longer tracked; remove it`,
          filePath,
        });
      }
    }
  }
  return untracked;
}

function sourceShapeFileViolations(filePath: string): Violation[] {
  const buffer = snapshot.read(filePath);
  if (!buffer) return missingBaselineViolationsFor(filePath);
  if (!shouldScan(filePath)) return [];
  const source = buffer.toString("utf8");
  return [
    ...findSuppressionViolations(filePath, source),
    ...(shouldCheckRustNonWireValueParams(filePath)
      ? findRustNonWireValueParamViolations(filePath, source)
      : []),
    ...(extensionOf(filePath) === ".rs"
      ? []
      : findStarExportViolations(filePath, source)),
  ];
}

function sourceShapeViolations(): Violation[] {
  const files = snapshot.files;
  const violations = files.flatMap(sourceShapeFileViolations);
  if (snapshot.full) {
    violations.push(...untrackedBaselineViolations(new Set(files)));
  }
  return violations;
}

function parentDirectoryOf(filePath: string): string {
  const slash = filePath.lastIndexOf("/");
  return slash < 0 ? "." : filePath.slice(0, slash);
}

function findDirectoryFileCountViolation(
  dirPath: string,
  currentCount: number,
  baselineCount: number | undefined,
): Violation | null {
  if (baselineCount !== undefined) {
    if (currentCount === 0) {
      return {
        detail:
          "directory file count baseline refers to a directory with no counted tracked files; remove it",
        filePath: dirPath,
      };
    }
    if (currentCount <= directoryFileLimit) {
      return {
        detail: `directory file count baseline is no longer needed; current count is ${currentCount} within the default ${directoryFileLimit}-file limit`,
        filePath: dirPath,
      };
    }
    if (currentCount > baselineCount) {
      return {
        detail: `directory has ${currentCount} tracked files but baseline allows ${baselineCount}`,
        filePath: dirPath,
      };
    }
    return currentCount < baselineCount
      ? {
          detail: `directory file count baseline is stale; current count is ${currentCount} but baseline allows ${baselineCount}; lower it to the current count`,
          filePath: dirPath,
        }
      : null;
  }

  return currentCount > directoryFileLimit
    ? {
        detail: `directory has ${currentCount} tracked files but default limit allows ${directoryFileLimit}`,
        filePath: dirPath,
      }
    : null;
}

function directoryFileCountViolations(): Violation[] {
  const counts = new Map<string, number>();
  for (const filePath of snapshot.allFiles) {
    if (!shouldCheckFileSize(filePath)) continue;
    const dir = parentDirectoryOf(filePath);
    counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }

  const dirsToCheck = snapshot.full
    ? new Set([...counts.keys(), ...Object.keys(directoryFileCountBaseline)])
    : new Set(snapshot.files.map(parentDirectoryOf));

  const violations: Violation[] = [];
  for (const dirPath of [...dirsToCheck].sort()) {
    const violation = findDirectoryFileCountViolation(
      dirPath,
      counts.get(dirPath) ?? 0,
      directoryFileCountBaseline[dirPath],
    );
    if (violation) violations.push(violation);
  }
  return violations;
}

const violations: Violation[] = [];
for (const [baseline, applicable] of [
  [fileSizeBaseline, shouldCheckFileSize],
  [suppressionBaseline, shouldScan],
  [approvedStarExports, shouldScan],
  [rustNonWireValueParamBaseline, shouldCheckRustNonWireValueParams],
] as const) {
  for (const filePath of Object.keys(baseline)) {
    if (!applicable(filePath)) {
      violations.push({
        filePath,
        detail:
          "baseline refers to an excluded file; remove the unused allowance",
      });
    }
  }
}
violations.push(
  ...directoryFileCountViolations(),
  ...fileSizeViolations(),
  ...sourceShapeViolations(),
);

if (violations.length > 0) {
  console.error(
    "error source-shape: source-shape budgets, directory file counts, suppressions, non-wire Rust &Value parameters, or barrel facades exceeded the approved baseline.",
  );
  for (const violation of violations) {
    console.error(`  ${violation.filePath}: ${violation.detail}`);
  }
  console.error(
    "Remove the new suppression/barrel, replace non-wire &Value parameters with a Verified* wrapper or typed struct (or move parsing into a wire boundary module), split files or move files into feature subfolders, or update the baseline intentionally with reviewer context.",
  );
  process.exit(1);
}
