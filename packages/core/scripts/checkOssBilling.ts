import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const FORBIDDEN_OSS_PATTERN = /stripe|revenuecat|billing/i;
const MIN_ASCII_RUN = 4;
const MAX_REPORTED_MATCHES = 20;
/** The crates whose tests also run without billing. */
export const OSS_CRATES = [
  "tearleads-proto",
  "tearleads-client",
  "tearleads-ffi",
  "tearleads-engine",
  "tearleads-runtime",
  "tearleads-engine-wasm",
  "tearleads-native",
  "tearleads-host",
  "tearleads-cli",
  "tearleads-sim",
  "tearleads-fuzz",
];
/** Their tests dominate the workspace suite, so CI runs each apart. */
const CLI_CRATE = "tearleads-cli";
const ENGINE_CRATE = "tearleads-engine";
const RUNTIME_CRATE = "tearleads-runtime";
const SPLIT_CRATES = new Set([CLI_CRATE, ENGINE_CRATE, RUNTIME_CRATE]);

export interface ForbiddenOssMatch {
  readonly offset: number;
  readonly snippet: string;
}

/**
 * Scans raw artifact bytes for printable ASCII runs containing commercial
 * billing terms (`stripe`, `revenuecat`, or `billing`, case-insensitive).
 */
export function findForbiddenOssTerms(
  bytes: Uint8Array,
): readonly ForbiddenOssMatch[] {
  const matches: ForbiddenOssMatch[] = [];
  const decoder = new TextDecoder("ascii");
  let runStart = -1;

  const flushRun = (runEnd: number): void => {
    if (runStart < 0 || runEnd - runStart < MIN_ASCII_RUN) {
      runStart = -1;
      return;
    }
    const text = decoder.decode(bytes.subarray(runStart, runEnd));
    if (FORBIDDEN_OSS_PATTERN.test(text)) {
      matches.push({
        offset: runStart,
        snippet: text.length > 120 ? `${text.slice(0, 120)}...` : text,
      });
    }
    runStart = -1;
  };

  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i] ?? 0;
    if (b >= 0x20 && b <= 0x7e) {
      if (runStart < 0) {
        runStart = i;
      }
    } else {
      flushRun(i);
      if (matches.length >= MAX_REPORTED_MATCHES) {
        return matches;
      }
    }
  }
  flushRun(bytes.length);
  return matches;
}

function nativeLibraryName(): string {
  switch (process.platform) {
    case "darwin":
      return "libtearleads_native.dylib";
    case "linux":
      return "libtearleads_native.so";
    case "win32":
      return "tearleads_native.dll";
    default:
      throw new Error(`Unsupported platform: ${process.platform}`);
  }
}

function cliBinaryName(): string {
  return process.platform === "win32" ? "tearleads.exe" : "tearleads";
}

function runCargo(cwd: string, args: readonly string[]): void {
  const proc = Bun.spawnSync(["cargo", ...args], {
    cwd,
    stderr: "inherit",
    stdout: "inherit",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `cargo ${args.join(" ")} exited with code ${proc.exitCode}`,
    );
  }
}

function verifyArtifacts(artifacts: readonly string[]): void {
  let failed = false;
  for (const artifactPath of artifacts) {
    if (!existsSync(artifactPath)) {
      throw new Error(`Expected OSS artifact missing at ${artifactPath}`);
    }
    const bytes = new Uint8Array(readFileSync(artifactPath));
    const matches = findForbiddenOssTerms(bytes);
    if (matches.length > 0) {
      failed = true;
      console.error(
        `FAIL ${artifactPath}: found ${matches.length} forbidden commercial billing match(es):`,
      );
      for (const match of matches) {
        console.error(`  offset=${match.offset}: ${match.snippet}`);
      }
    } else {
      console.log(
        `OK ${artifactPath} (${bytes.byteLength} bytes): 0 commercial billing/Stripe/RevenueCat strings`,
      );
    }
  }

  if (failed) {
    process.exit(1);
  }
}

function testCrates(
  pkgRoot: string,
  crates: readonly string[],
  extraArgs: readonly string[] = [],
): void {
  runCargo(pkgRoot, [
    "test",
    "--locked",
    "--no-default-features",
    ...crates.flatMap((name) => ["-p", name]),
    ...extraArgs,
  ]);
}

function resolveTargetDir(pkgRoot: string): string {
  const { CARGO_TARGET_DIR } = process.env;
  return CARGO_TARGET_DIR
    ? resolve(CARGO_TARGET_DIR)
    : resolve(pkgRoot, "target");
}

function checkWasmArtifacts(pkgRoot: string): void {
  const targetDir = resolveTargetDir(pkgRoot);

  runCargo(pkgRoot, [
    "build",
    "--locked",
    "--release",
    "--no-default-features",
    "--target",
    "wasm32-unknown-unknown",
    "-p",
    "tearleads-wasm",
  ]);
  runCargo(pkgRoot, [
    "build",
    "--locked",
    "--release",
    "--no-default-features",
    "--target",
    "wasm32-wasip1",
    "-p",
    "tearleads-engine-wasm",
  ]);

  verifyArtifacts([
    resolve(targetDir, "wasm32-unknown-unknown/release/tearleads_wasm.wasm"),
    resolve(targetDir, "wasm32-wasip1/release/tearleads_engine_wasm.wasm"),
  ]);
}

function checkNativeArtifact(pkgRoot: string): void {
  const targetDir = resolveTargetDir(pkgRoot);

  runCargo(pkgRoot, [
    "build",
    "--locked",
    "--profile",
    "release-native",
    "--no-default-features",
    "-p",
    "tearleads-native",
  ]);

  verifyArtifacts([resolve(targetDir, "release-native", nativeLibraryName())]);
}

function checkCliArtifact(pkgRoot: string): void {
  const targetDir = resolveTargetDir(pkgRoot);

  runCargo(pkgRoot, [
    "build",
    "--locked",
    "--profile",
    "release-native",
    "--no-default-features",
    "-p",
    "tearleads-cli",
  ]);

  verifyArtifacts([resolve(targetDir, "release-native", cliBinaryName())]);
}

const ENGINE_SYNC_TEST_FILTER = "sync::";

/** The parts that CI runs side by side. Together they are the whole check. */
const PARTS = new Map<string, (pkgRoot: string) => void>([
  [
    "engine-sync-tests",
    (pkgRoot) =>
      testCrates(pkgRoot, [ENGINE_CRATE], ["--", ENGINE_SYNC_TEST_FILTER]),
  ],
  [
    "engine-other-tests",
    (pkgRoot) =>
      testCrates(
        pkgRoot,
        [ENGINE_CRATE],
        ["--", "--skip", ENGINE_SYNC_TEST_FILTER],
      ),
  ],
  [
    "runtime-tests",
    (pkgRoot) =>
      testCrates(pkgRoot, [RUNTIME_CRATE], ["--features", "dev-services"]),
  ],
  ["cli-tests", (pkgRoot) => testCrates(pkgRoot, [CLI_CRATE])],
  [
    "other-tests",
    (pkgRoot) =>
      testCrates(
        pkgRoot,
        OSS_CRATES.filter((name) => !SPLIT_CRATES.has(name)),
      ),
  ],
  ["wasm-artifacts", checkWasmArtifacts],
  ["native-artifact", checkNativeArtifact],
  ["cli-artifact", checkCliArtifact],
]);

const ENGINE_TEST_PARTS = ["engine-sync-tests", "engine-other-tests"] as const;

const ARTIFACT_PARTS = [
  "wasm-artifacts",
  "native-artifact",
  "cli-artifact",
] as const;

function expandParts(names: readonly string[]): readonly string[] {
  if (names.length === 0) return [...PARTS.keys()];
  return names.flatMap((name) => {
    if (name === "engine-tests") return ENGINE_TEST_PARTS;
    if (name === "artifacts") return ARTIFACT_PARTS;
    return [name];
  });
}

function main(names: readonly string[]): void {
  const pkgRoot = resolve(import.meta.dir, "..");
  const checks = expandParts(names).map((name) => {
    const check = PARTS.get(name);
    if (!check) {
      throw new Error(
        `Unknown part ${name}. Known: ${[...PARTS.keys(), "engine-tests", "artifacts"].join(", ")}`,
      );
    }
    return check;
  });
  for (const check of checks) {
    check(pkgRoot);
  }
}

if (import.meta.main) {
  main(process.argv.slice(2));
}
