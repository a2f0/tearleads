import {
  type Dirent,
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PREBUILT_CORE_WASM_ENV = "TEARLEADS_CORE_USE_PREBUILT_WASM";
const NATIVE_CORE_LIBRARY_PATH_ENV = "TEARLEADS_NATIVE_LIBRARY_PATH";
export const DEFAULT_REPO_PACKAGES_DIR = fileURLToPath(
  new URL("../..", import.meta.url),
);

const IGNORED_DIRECTORY_NAMES = new Set([
  ".git",
  ".turbo",
  "node_modules",
  "target",
]);
const IGNORED_FILE_NAMES = new Set([".DS_Store"]);
// Markdown and Rust tests do not feed what cargo builds. Matches `tests/` too.
const NOT_IN_CORE_BUILD_PATTERN =
  /\.md$|^tests$|^tests(?:_[a-z0-9_]+)?\.rs$|_tests\.rs$/;
// Non-product crates excluded from packages/core/turbo.json build inputs
// (their Cargo.toml manifests stay checked since Cargo parses workspace members).
const NON_PRODUCT_CORE_CRATE_SOURCE_PATTERN =
  /^crates\/tearleads-(?:bench|cli|fuzz|sim)\/(?:src|seeds|tests)(?:\/|$)/;
// Matches packages/client-sdk/tsconfig.build.json exclusions and non-compiled
// Markdown docs so editing tests or READMEs does not mark built dist stale.
const WORKSPACE_DEP_IGNORED_FILE_PATTERN =
  /\.(?:test\.tsx?|testFixtures\.ts|testUtils\.ts|md)$/;

// Inputs under packages/core that feed packages/core/pkg/native/libtearleads_native.*.
// target/, pkg/, and TypeScript files under src/ and scripts/ are excluded so
// cargo build artifacts and TS edits do not trigger false native rebuilds.
const NATIVE_CORE_SOURCE_INPUTS = [
  "Cargo.toml",
  "Cargo.lock",
  "native-abi.json",
  "crates",
  "proto",
] as const;

export interface BuiltWorkspaceDepSpec {
  readonly dir: string;
  readonly name: string;
}

export interface AssertBuiltWorkspaceDepsOptions {
  readonly onFailure?: ((message: string) => never) | undefined;
  readonly suiteName?: string | undefined;
}

export interface NativeCoreLibraryGuardOptions {
  readonly allowMissing?: boolean | undefined;
  readonly coreDir?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly libraryPath?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly suiteName?: string | undefined;
}

export interface AssertNativeCoreLibraryOptions
  extends NativeCoreLibraryGuardOptions {
  readonly onFailure?: ((message: string) => never) | undefined;
}

export type BuiltArtifactCheckResult =
  | { readonly status: "fresh" }
  | { readonly reason: string; readonly status: "skipped" }
  | {
      readonly message: string;
      readonly reason: "missing" | "stale";
      readonly status: "failed";
    };

interface NewestFile {
  readonly mtimeMs: number;
  readonly path: string;
}

function toPosixRelativePath(baseDir: string, fullPath: string): string {
  return relative(baseDir, fullPath).replaceAll("\\", "/");
}

function isMissingPathError(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) {
    return false;
  }
  return error.code === "ENOENT" || error.code === "ENOTDIR";
}

// Mirrors `[ -n "${TEARLEADS_CORE_USE_PREBUILT_WASM:-}" ]` in
// packages/core/scripts/buildNative.sh so the preload and build script agree.
function isNonEmptyEnvVar(value: string | undefined): boolean {
  return value !== undefined && value.length > 0;
}

/** Why a prebuilt core is not compared with the sources, or null if it is no prebuilt one. */
export function prebuiltCoreReason(
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  return isNonEmptyEnvVar(env[PREBUILT_CORE_WASM_ENV])
    ? `prebuilt core mode (${PREBUILT_CORE_WASM_ENV})`
    : null;
}

function canonicalPathOrResolved(targetPath: string): string {
  const resolvedPath = resolve(targetPath);
  const missingSegments: string[] = [];
  let cursor = resolvedPath;
  while (true) {
    try {
      const realCursor = realpathSync(cursor);
      return missingSegments.length === 0
        ? realCursor
        : join(realCursor, ...missingSegments.reverse());
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) {
        return resolvedPath;
      }
      missingSegments.push(basename(cursor));
      cursor = parent;
    }
  }
}

function nativeLibraryFileNameForPlatform(platform: NodeJS.Platform): string {
  switch (platform) {
    case "darwin":
      return "libtearleads_native.dylib";
    case "win32":
      return "tearleads_native.dll";
    default:
      return "libtearleads_native.so";
  }
}

function walkNewestFileInDirectory(
  baseDir: string,
  dirPath: string,
  current: NewestFile | null,
  exclude?: (name: string, relativePath: string) => boolean,
): NewestFile | null {
  let newest = current;
  let entries: Dirent[];
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch (error) {
    if (isMissingPathError(error)) {
      return newest;
    }
    throw error;
  }
  for (const entry of entries) {
    const entryPath = join(dirPath, entry.name);
    const relativePath = toPosixRelativePath(baseDir, entryPath);
    if (entry.isDirectory()) {
      if (
        IGNORED_DIRECTORY_NAMES.has(entry.name) ||
        exclude?.(entry.name, relativePath)
      ) {
        continue;
      }
      newest = walkNewestFileInDirectory(baseDir, entryPath, newest, exclude);
      continue;
    }
    if (
      !entry.isFile() ||
      IGNORED_FILE_NAMES.has(entry.name) ||
      exclude?.(entry.name, relativePath)
    ) {
      continue;
    }
    let stats: ReturnType<typeof statSync>;
    try {
      stats = statSync(entryPath);
    } catch (error) {
      if (isMissingPathError(error)) {
        continue;
      }
      throw error;
    }
    if (newest === null || stats.mtimeMs > newest.mtimeMs) {
      newest = {
        mtimeMs: stats.mtimeMs,
        path: relativePath,
      };
    }
  }
  return newest;
}

function findNewestFileInInputs(
  baseDir: string,
  relativeInputs: readonly string[],
  exclude?: (name: string, relativePath: string) => boolean,
): NewestFile | null {
  let newest: NewestFile | null = null;
  for (const relativeInput of relativeInputs) {
    const fullPath = join(baseDir, relativeInput);
    let stats: ReturnType<typeof lstatSync>;
    try {
      stats = lstatSync(fullPath);
    } catch (error) {
      if (isMissingPathError(error)) {
        continue;
      }
      throw error;
    }
    if (stats.isDirectory()) {
      newest = walkNewestFileInDirectory(baseDir, fullPath, newest, exclude);
      continue;
    }
    const fileName = basename(fullPath);
    const relativePath = toPosixRelativePath(baseDir, fullPath);
    if (
      stats.isFile() &&
      !IGNORED_FILE_NAMES.has(fileName) &&
      !exclude?.(fileName, relativePath) &&
      (newest === null || stats.mtimeMs > newest.mtimeMs)
    ) {
      newest = {
        mtimeMs: stats.mtimeMs,
        path: relativePath,
      };
    }
  }
  return newest;
}

/** The newest file that cargo builds the engine from, for the library and for WASM. */
export function findNewestCoreSource(coreDir: string): NewestFile | null {
  return findNewestFileInInputs(
    coreDir,
    NATIVE_CORE_SOURCE_INPUTS,
    (name, relativePath) =>
      NOT_IN_CORE_BUILD_PATTERN.test(name) ||
      NON_PRODUCT_CORE_CRATE_SOURCE_PATTERN.test(relativePath),
  );
}

export const TURBO_MTIME_CAVEAT =
  "`turbo run test` and `bun run build:packages` cache on content hash — after an mtime-only change (git checkout, rebase, stash pop) they can report success without rewriting outputs. Prefer the command above.";

export function formatGuardFailure(
  summary: string,
  detail: string,
  command: string,
  footnote: string,
  actionHeading = "Rebuild it:",
): string {
  return `${summary}\n${detail}\n\n${actionHeading}\n  ${command}\n\n${footnote}`;
}

export function statFileMtimeMs(filePath: string): number | null {
  try {
    const stats = statSync(filePath);
    return stats.isFile() ? stats.mtimeMs : null;
  } catch (error) {
    if (isMissingPathError(error)) {
      return null;
    }
    throw error;
  }
}

// Bun does not stop the run when a preload throws: it reports the error once,
// then loads the next test file — where test globals never registered, so every
// file cascades and buries the actionable error under thousands of lines of
// noise. Exiting is the only way to fail fast with one readable message.
function exitWithGuardFailure(message: string): never {
  console.error(message);
  process.exit(1);
}

/**
 * Checks whether a workspace package's built `dist/` exists and is at least as
 * new as its `src/` files.
 */
export function checkBuiltWorkspaceDepFresh(
  dep: BuiltWorkspaceDepSpec,
  suiteName = "test suite",
): BuiltArtifactCheckResult {
  const baseDir = resolve(dep.dir);
  const srcNewest = findNewestFileInInputs(baseDir, ["src"], (fileName) =>
    WORKSPACE_DEP_IGNORED_FILE_PATTERN.test(fileName),
  );
  if (srcNewest === null) {
    // Unexpected layout — do not let the freshness guard itself break the run;
    // turbo/CI build before tests regardless.
    return { reason: "source directory unavailable", status: "skipped" };
  }

  const distNewest = findNewestFileInInputs(baseDir, ["dist"]);
  const depDetail = `The ${suiteName} binds to the built dist, so tests would otherwise fail mid-run with a confusing "Export named ... not found" error.`;
  const depCommand = `bun run --filter='${dep.name}' build`;
  if (distNewest === null) {
    return {
      message: formatGuardFailure(
        `${dep.name} dist is stale (its built output is missing).`,
        depDetail,
        depCommand,
        TURBO_MTIME_CAVEAT,
      ),
      reason: "missing",
      status: "failed",
    };
  }

  if (srcNewest.mtimeMs > distNewest.mtimeMs) {
    return {
      message: formatGuardFailure(
        `${dep.name} dist is stale (its source is newer than its build: ${srcNewest.path}).`,
        depDetail,
        depCommand,
        TURBO_MTIME_CAVEAT,
      ),
      reason: "stale",
      status: "failed",
    };
  }

  return { status: "fresh" };
}

/**
 * Checks whether `@tearleads/core`'s native library exists and is at least as
 * new as the Rust/Protobuf/ABI sources under `packages/core`.
 *
 * When `TEARLEADS_CORE_USE_PREBUILT_WASM` is enabled (as CI's `use-core-wasm`
 * action sets after restoring `tearleads-core-wasm`, whose zip-preserved mtimes
 * can be older than downstream `actions/checkout` timestamps), existence is
 * still enforced while source-mtime staleness is skipped. Custom library paths
 * outside `packages/core/pkg/native` (for example via
 * `TEARLEADS_NATIVE_LIBRARY_PATH`) likewise check existence without comparing
 * against local repo source mtimes.
 */
export function checkNativeCoreLibraryFresh(
  options: NativeCoreLibraryGuardOptions = {},
): BuiltArtifactCheckResult {
  const coreDir = resolve(
    options.coreDir ?? join(DEFAULT_REPO_PACKAGES_DIR, "core"),
  );
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const suiteName = options.suiteName ?? "test suite";
  const allowMissing = options.allowMissing ?? false;

  const envLibraryPath = env[NATIVE_CORE_LIBRARY_PATH_ENV]?.trim();
  const defaultLibraryPath = join(
    coreDir,
    "pkg",
    "native",
    nativeLibraryFileNameForPlatform(platform),
  );
  const libraryPath = resolve(
    options.libraryPath ??
      (envLibraryPath && envLibraryPath.length > 0
        ? envLibraryPath
        : defaultLibraryPath),
  );
  const isCustomLibraryPath =
    canonicalPathOrResolved(libraryPath) !==
    canonicalPathOrResolved(defaultLibraryPath);

  const libraryMtimeMs = statFileMtimeMs(libraryPath);
  if (libraryMtimeMs === null) {
    if (!isCustomLibraryPath && allowMissing) {
      return { reason: "native library absent", status: "skipped" };
    }
    const message = isCustomLibraryPath
      ? formatGuardFailure(
          `The configured native @tearleads/core library is missing (${libraryPath}).`,
          `The ${suiteName} cannot load a custom native library path that does not exist.`,
          `unset ${NATIVE_CORE_LIBRARY_PATH_ENV}`,
          `Check ${NATIVE_CORE_LIBRARY_PATH_ENV} (or any explicit native library path override), or unset it to use packages/core/pkg/native.`,
          "Fix the path or unset the override:",
        )
      : formatGuardFailure(
          `The native @tearleads/core library is missing (${libraryPath}).`,
          `The ${suiteName} runs its engine tests on it and does not fall back to the WASM engine.`,
          "bun run --cwd packages/core build:native",
          "On a fresh checkout without built WASM bundles, build the full package instead:\n  bun run --filter='@tearleads/core' build",
          "Build it:",
        );
    return { message, reason: "missing", status: "failed" };
  }

  const prebuilt = prebuiltCoreReason(env);
  if (prebuilt) return { reason: prebuilt, status: "skipped" };

  if (isCustomLibraryPath) {
    return { reason: "custom native library path", status: "skipped" };
  }

  const newestSource = findNewestCoreSource(coreDir);
  if (newestSource === null) {
    return { reason: "core source inputs unavailable", status: "skipped" };
  }

  if (newestSource.mtimeMs > libraryMtimeMs) {
    return {
      message: formatGuardFailure(
        `The native @tearleads/core library is stale (${libraryPath} is older than ${newestSource.path}).`,
        `The ${suiteName} binds to packages/core/pkg/native, so an outdated library can cause false passes or failures against old Rust code.`,
        "bun run --cwd packages/core build:native",
        TURBO_MTIME_CAVEAT,
      ),
      reason: "stale",
      status: "failed",
    };
  }

  return { status: "fresh" };
}

/**
 * Preload guard failing fast when any built workspace dependency's `dist/` is
 * missing or older than its `src/`.
 */
export function assertBuiltWorkspaceDepsFresh(
  deps: readonly BuiltWorkspaceDepSpec[],
  options: AssertBuiltWorkspaceDepsOptions = {},
): void {
  const onFailure = options.onFailure ?? exitWithGuardFailure;
  for (const dep of deps) {
    const result = checkBuiltWorkspaceDepFresh(dep, options.suiteName);
    if (result.status === "failed") {
      onFailure(result.message);
    }
  }
}

/**
 * Preload guard failing fast when the native `@tearleads/core` library is
 * missing (unless `allowMissing: true`) or older than its Rust/Protobuf/ABI
 * sources.
 */
export function assertNativeCoreLibraryFresh(
  options: AssertNativeCoreLibraryOptions = {},
): void {
  const onFailure = options.onFailure ?? exitWithGuardFailure;
  const result = checkNativeCoreLibraryFresh(options);
  if (result.status === "failed") {
    onFailure(result.message);
  }
}
