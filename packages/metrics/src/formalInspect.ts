/**
 * Static inspection of one checkout's formal verification surface: plain
 * file reads, no compilation. `scripts/collectFormalMetrics.ts` hands it the
 * files `isFormalSourcePath` selects; files a historic day lacks count as 0.
 *
 * The registries moved from `formal/` to `formal/tla/` in December 2026, so
 * both locations are read (the newer one wins when both exist).
 */

import type {
  FormalSurface,
  LeanSurface,
  RustFormalSurface,
  TlaSurface,
} from "./formalVerification";

export interface FormalSourceFile {
  /** Repository-relative path with `/` separators. */
  readonly path: string;
  readonly content: string;
}

const FORMAL_ROOT = "formal/";
const CRATES_ROOT = "packages/core/crates/";
const REGISTRY_DIRS = ["formal/tla/", "formal/"] as const;
const MODELS_REGISTRY = "protocol-models.txt";
const MODEL_DURATIONS = "protocol-model-durations.txt";
const CONTROL_DURATIONS = "protocol-negative-control-durations.txt";
const VECTOR_PATTERN = /^formal\/(?:[^/]+\/)*vectors\/[^/]+\.json$/u;
const MAP_HEADER_PATTERN =
  /^\|\s*Model action(?: or predicate)?\s*\|\s*Production (?:implementation|seam)\s*\|$/u;
const MAP_SEPARATOR_PATTERN = /^\|[\s|:-]+\|$/u;
const THEOREM_PATTERN =
  /^\s*(?:@\[[^\]]*\]\s*)?(?:(?:private|protected|noncomputable)\s+)*theorem\s/u;
const LEMMA_PATTERN =
  /^\s*(?:@\[[^\]]*\]\s*)?(?:(?:private|protected)\s+)*lemma\s/u;
const KANI_PATTERN = /^\s*#\[kani::proof\]/u;
/** Real calls open their statement; comments and string literals do not. */
const BOLERO_PATTERN = /^\s*bolero::check!\s*\(/u;

function isLakeOutput(path: string): boolean {
  return path.includes("/.lake/");
}

/** Whether the collector must read this repository-relative path. */
export function isFormalSourcePath(path: string): boolean {
  if (path.startsWith(FORMAL_ROOT)) {
    if (isLakeOutput(path)) return false;
    return /\.(?:tla|lean|md|txt|json)$/u.test(path);
  }
  if (path.startsWith(CRATES_ROOT)) {
    return path.endsWith(".rs") || path.endsWith(".hex");
  }
  return false;
}

function lines(content: string): string[] {
  return content.split(/\r?\n/u);
}

function nonBlankLines(content: string): number {
  return lines(content).filter((line) => line.trim().length > 0).length;
}

/** Non-blank lines that are not `#` comments. */
function entryLines(content: string): string[] {
  return lines(content)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

/** `<seconds> <run>` duration entries: how many, and their total seconds. */
export function summarizeDurations(content: string): {
  readonly entries: number;
  readonly seconds: number;
} {
  let entries = 0;
  let seconds = 0;
  for (const line of entryLines(content)) {
    const match = /^(\d+)\s+\S/u.exec(line);
    if (!match) continue;
    entries += 1;
    seconds += Number(match[1]);
  }
  return { entries, seconds };
}

/** Rows of every `| Model action | Production … |` table in one document. */
export function countAbstractionMapRows(content: string): number {
  let rows = 0;
  let inTable = false;
  for (const raw of lines(content)) {
    const line = raw.trim();
    if (MAP_HEADER_PATTERN.test(line)) {
      inTable = true;
      continue;
    }
    if (!inTable) continue;
    if (!line.startsWith("|")) {
      inTable = false;
      continue;
    }
    if (!MAP_SEPARATOR_PATTERN.test(line)) rows += 1;
  }
  return rows;
}

/** Cases across a vector fixture's top-level arrays; 0 when unreadable. */
export function countVectorCases(content: string): number {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return 0;
  }
  if (Array.isArray(parsed)) return parsed.length;
  if (typeof parsed !== "object" || parsed === null) return 0;
  return Object.values(parsed).reduce<number>(
    (sum, value) => sum + (Array.isArray(value) ? value.length : 0),
    0,
  );
}

function countMatching(content: string, pattern: RegExp): number {
  return lines(content).filter((line) => pattern.test(line)).length;
}

function registryFile(
  byPath: ReadonlyMap<string, string>,
  name: string,
): string {
  for (const dir of REGISTRY_DIRS) {
    const content = byPath.get(`${dir}${name}`);
    if (content !== undefined) return content;
  }
  return "";
}

function inspectTla(
  files: readonly FormalSourceFile[],
  byPath: ReadonlyMap<string, string>,
): TlaSurface {
  const specs = files.filter(
    (file) => file.path.startsWith(FORMAL_ROOT) && file.path.endsWith(".tla"),
  );
  const docs = files.filter(
    (file) => file.path.startsWith(FORMAL_ROOT) && file.path.endsWith(".md"),
  );
  const models = summarizeDurations(registryFile(byPath, MODEL_DURATIONS));
  const controls = summarizeDurations(registryFile(byPath, CONTROL_DURATIONS));
  return {
    specs: specs.length,
    lines: specs.reduce((sum, file) => sum + nonBlankLines(file.content), 0),
    registeredModels: entryLines(registryFile(byPath, MODELS_REGISTRY)).length,
    negativeControls: controls.entries,
    modelCheckSeconds: models.seconds,
    negativeControlSeconds: controls.seconds,
    abstractionMapRows: docs.reduce(
      (sum, file) => sum + countAbstractionMapRows(file.content),
      0,
    ),
  };
}

function inspectLean(files: readonly FormalSourceFile[]): LeanSurface {
  const sources = files.filter(
    (file) =>
      file.path.startsWith(FORMAL_ROOT) &&
      file.path.endsWith(".lean") &&
      !isLakeOutput(file.path),
  );
  const vectors = files.filter((file) => VECTOR_PATTERN.test(file.path));
  return {
    files: sources.length,
    lines: sources.reduce((sum, file) => sum + nonBlankLines(file.content), 0),
    theorems: sources.reduce(
      (sum, file) => sum + countMatching(file.content, THEOREM_PATTERN),
      0,
    ),
    lemmas: sources.reduce(
      (sum, file) => sum + countMatching(file.content, LEMMA_PATTERN),
      0,
    ),
    vectorFiles: vectors.length,
    vectorCases: vectors.reduce(
      (sum, file) => sum + countVectorCases(file.content),
      0,
    ),
  };
}

function inspectRust(files: readonly FormalSourceFile[]): RustFormalSurface {
  const rust = files.filter(
    (file) => file.path.startsWith(CRATES_ROOT) && file.path.endsWith(".rs"),
  );
  const seeds = files.filter(
    (file) => file.path.startsWith(CRATES_ROOT) && file.path.endsWith(".hex"),
  );
  return {
    kaniProofs: rust.reduce(
      (sum, file) => sum + countMatching(file.content, KANI_PATTERN),
      0,
    ),
    boleroTargets: rust.reduce(
      (sum, file) => sum + countMatching(file.content, BOLERO_PATTERN),
      0,
    ),
    seedFiles: seeds.length,
    seedCases: seeds.reduce(
      (sum, file) => sum + entryLines(file.content).length,
      0,
    ),
  };
}

export function inspectFormalSurface(
  files: readonly FormalSourceFile[],
): FormalSurface {
  const relevant = files.filter((file) => isFormalSourcePath(file.path));
  const byPath = new Map(relevant.map((file) => [file.path, file.content]));
  return {
    tla: inspectTla(relevant, byPath),
    lean: inspectLean(relevant),
    rust: inspectRust(relevant),
  };
}
