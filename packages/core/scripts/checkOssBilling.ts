import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const FORBIDDEN_OSS_PATTERN = /stripe|revenuecat|billing/i;
const MIN_ASCII_RUN = 4;
const MAX_REPORTED_MATCHES = 20;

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

function main(): void {
  const pkgRoot = resolve(import.meta.dir, "..");
  const { CARGO_TARGET_DIR } = process.env;
  const targetDir = CARGO_TARGET_DIR
    ? resolve(CARGO_TARGET_DIR)
    : resolve(pkgRoot, "target");

  runCargo(pkgRoot, [
    "test",
    "--locked",
    "--no-default-features",
    "-p",
    "tearleads-proto",
    "-p",
    "tearleads-client",
    "-p",
    "tearleads-ffi",
    "-p",
    "tearleads-engine",
    "-p",
    "tearleads-engine-wasm",
    "-p",
    "tearleads-native",
    "-p",
    "tearleads-host",
    "-p",
    "tearleads-cli",
    "-p",
    "tearleads-sim",
    "-p",
    "tearleads-fuzz",
  ]);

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
  runCargo(pkgRoot, [
    "build",
    "--locked",
    "--profile",
    "release-native",
    "--no-default-features",
    "-p",
    "tearleads-native",
  ]);
  runCargo(pkgRoot, [
    "build",
    "--locked",
    "--profile",
    "release-native",
    "--no-default-features",
    "-p",
    "tearleads-cli",
  ]);

  verifyArtifacts([
    resolve(targetDir, "wasm32-unknown-unknown/release/tearleads_wasm.wasm"),
    resolve(targetDir, "wasm32-wasip1/release/tearleads_engine_wasm.wasm"),
    resolve(targetDir, "release-native", nativeLibraryName()),
    resolve(targetDir, "release-native", cliBinaryName()),
  ]);
}

if (import.meta.main) {
  main();
}
