import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { findForbiddenOssTerms, OSS_CRATES } from "./checkOssBilling";

const scriptsDir = import.meta.dir;
const pkgRoot = resolve(scriptsDir, "..");
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

function createCargoStub(): { binDir: string; logPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "oss-billing-scripts-"));
  tempDirs.push(dir);
  const logPath = join(dir, "cargo.log");
  const stubPath = join(dir, "cargo");
  writeFileSync(
    stubPath,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "$STUB_CARGO_LOG"\nexit 0\n`,
  );
  chmodSync(stubPath, 0o755);
  return { binDir: dir, logPath };
}

describe("findForbiddenOssTerms", () => {
  test("returns empty for clean OSS binary payloads", () => {
    const clean = new TextEncoder().encode(
      "tearleads.engine.v1.EngineSystemService/GetVersion\0sync_ok\0",
    );
    expect(findForbiddenOssTerms(clean)).toEqual([]);
  });

  test("flags stripe, revenuecat, and billing strings case-insensitively", () => {
    const dirty = new TextEncoder().encode(
      "ok_prefix\0createStripeCheckout\0RevenueCatWebhook\0billing_paused\0",
    );
    const matches = findForbiddenOssTerms(dirty);
    expect(matches.map((m) => m.snippet)).toEqual([
      "createStripeCheckout",
      "RevenueCatWebhook",
      "billing_paused",
    ]);
  });
});

describe("the parts that CI runs side by side", () => {
  const nativeName =
    process.platform === "darwin"
      ? "libtearleads_native.dylib"
      : process.platform === "win32"
        ? "tearleads_native.dll"
        : "libtearleads_native.so";
  const cliName = process.platform === "win32" ? "tearleads.exe" : "tearleads";
  const artifactFiles = [
    {
      owner: "wasm-artifacts",
      rel: "wasm32-unknown-unknown/release/tearleads_wasm.wasm",
    },
    {
      owner: "wasm-artifacts",
      rel: "wasm32-wasip1/release/tearleads_engine_wasm.wasm",
    },
    { owner: "native-artifact", rel: `release-native/${nativeName}` },
    { owner: "cli-artifact", rel: `release-native/${cliName}` },
  ] as const;

  function writeStubArtifacts(
    targetDir: string,
    overrides: {
      readonly dirty?: string;
      readonly omit?: string;
    } = {},
  ): void {
    for (const { rel } of artifactFiles) {
      if (rel === overrides.omit) continue;
      const fullPath = join(targetDir, rel);
      mkdirSync(resolve(fullPath, ".."), { recursive: true });
      writeFileSync(
        fullPath,
        rel === overrides.dirty ? "leaked_stripe_token" : "clean-oss-binary",
      );
    }
  }

  function run(
    parts: readonly string[],
    options: {
      readonly dirty?: string;
      readonly omit?: string;
    } = {},
  ): {
    calls: string[];
    exitCode: number | null;
  } {
    const { binDir, logPath } = createCargoStub();
    const targetDir = join(binDir, "target");
    writeStubArtifacts(targetDir, options);
    const { PATH = "" } = process.env;
    const { exitCode } = Bun.spawnSync(
      [process.execPath, join(scriptsDir, "checkOssBilling.ts"), ...parts],
      {
        env: {
          ...process.env,
          CARGO_TARGET_DIR: targetDir,
          PATH: `${binDir}:${PATH}`,
          STUB_CARGO_LOG: logPath,
        },
        stderr: "pipe",
        stdout: "pipe",
      },
    );
    const log = existsSync(logPath) ? readFileSync(logPath, "utf8").trim() : "";
    return { calls: log === "" ? [] : log.split("\n"), exitCode };
  }

  test("are together the whole check", () => {
    const engineSync = run(["engine-sync-tests"]);
    const engineOther = run(["engine-other-tests"]);
    const engine = run(["engine-tests"]);
    const engineWasm = run(["engine-wasm-tests"]);
    const cliTests = run(["cli-tests"]);
    const others = run(["other-tests"]);
    const wasm = run(["wasm-artifacts"]);
    const native = run(["native-artifact"]);
    const cli = run(["cli-artifact"]);
    const artifacts = run(["artifacts"]);
    const all = run([]);

    for (const result of [
      engineSync,
      engineOther,
      engine,
      engineWasm,
      cliTests,
      others,
      wasm,
      native,
      cli,
      artifacts,
      all,
    ]) {
      expect(result.exitCode).toBe(0);
    }
    expect(engineSync.calls).toEqual([
      "test --locked --no-default-features -p tearleads-engine -- sync::",
    ]);
    expect(engineOther.calls).toEqual([
      "test --locked --no-default-features -p tearleads-engine -- --skip sync::",
    ]);
    expect(engine.calls).toEqual([...engineSync.calls, ...engineOther.calls]);
    expect(engineWasm.calls).toEqual([
      "test --locked --no-default-features -p tearleads-engine-wasm --features dev-services",
    ]);
    expect(cliTests.calls).toEqual([
      "test --locked --no-default-features -p tearleads-cli",
    ]);
    expect(others.calls).toHaveLength(1);
    expect(others.calls[0]?.match(/-p \S+/g)).toHaveLength(7);
    expect(others.calls[0]).not.toMatch(/-p tearleads-cli( |$)/);
    expect(others.calls[0]).not.toMatch(/-p tearleads-engine( |$)/);
    expect(others.calls[0]).not.toMatch(/-p tearleads-engine-wasm( |$)/);
    expect(wasm.calls).toEqual([
      "build --locked --release --no-default-features --target wasm32-unknown-unknown -p tearleads-wasm",
      "build --locked --release --no-default-features --target wasm32-wasip1 -p tearleads-engine-wasm",
    ]);
    expect(native.calls).toEqual([
      "build --locked --profile release-native --no-default-features -p tearleads-native",
    ]);
    expect(cli.calls).toEqual([
      "build --locked --profile release-native --no-default-features -p tearleads-cli",
    ]);
    expect(artifacts.calls).toEqual([
      ...wasm.calls,
      ...native.calls,
      ...cli.calls,
    ]);
    expect(all.calls).toEqual([
      ...engineSync.calls,
      ...engineOther.calls,
      ...engineWasm.calls,
      ...cliTests.calls,
      ...others.calls,
      ...wasm.calls,
      ...native.calls,
      ...cli.calls,
    ]);
  });

  test("each split artifact part scans exactly its own outputs", () => {
    const splitParts = [
      "wasm-artifacts",
      "native-artifact",
      "cli-artifact",
    ] as const;
    for (const { owner, rel } of artifactFiles) {
      for (const part of splitParts) {
        const expected = part === owner ? 1 : 0;
        expect(
          run([part], { omit: rel }).exitCode,
          `omit ${rel} -> ${part}`,
        ).toBe(expected);
        expect(
          run([part], { dirty: rel }).exitCode,
          `dirty ${rel} -> ${part}`,
        ).toBe(expected);
      }
    }
  });

  test("test every crate that has a billing feature", async () => {
    const optional: string[] = [];
    for (const path of new Bun.Glob("crates/*/Cargo.toml").scanSync(pkgRoot)) {
      const manifest = Bun.TOML.parse(
        await Bun.file(join(pkgRoot, path)).text(),
      ) as { features?: { billing?: string[] }; package: { name: string } };
      if (manifest.features?.billing) optional.push(manifest.package.name);
    }
    // The benchmarks are no product, and the page's WASM is built and scanned.
    const untested = ["tearleads-bench", "tearleads-wasm"];
    expect([...OSS_CRATES, ...untested].sort()).toEqual(optional.sort());
  });

  test("an unknown part runs nothing and fails", () => {
    expect(run(["artefacts"])).toEqual({ calls: [], exitCode: 1 });
  });
});

describe("TEARLEADS_CORE_OSS build script gating", () => {
  test("buildWasm, buildEngineWasm, and buildNative fail closed when combined with prebuilt WASM", () => {
    for (const name of [
      "buildWasm.sh",
      "buildEngineWasm.sh",
      "buildNative.sh",
    ]) {
      const proc = Bun.spawnSync(["bash", join(scriptsDir, name)], {
        env: {
          ...process.env,
          TEARLEADS_CORE_OSS: "1",
          TEARLEADS_CORE_USE_PREBUILT_WASM: "1",
        },
        stderr: "pipe",
        stdout: "pipe",
      });
      expect(proc.exitCode).toBe(1);
      expect(proc.stderr.toString()).toContain("cannot be combined");
    }
  });

  test("wasmCargoFlags passes --no-default-features only when TEARLEADS_CORE_OSS is set", () => {
    const { binDir, logPath } = createCargoStub();
    const { PATH = "" } = process.env;
    const baseEnv = {
      ...process.env,
      PATH: `${binDir}:${PATH}`,
      PKG_ROOT: pkgRoot,
      STUB_CARGO_LOG: logPath,
    };

    const hosted = Bun.spawnSync(
      [
        "bash",
        "-c",
        `. "${join(scriptsDir, "wasmCargoFlags.sh")}" && wasm_cargo_build -p tearleads-wasm`,
      ],
      { env: { ...baseEnv, TEARLEADS_CORE_OSS: "" } },
    );
    expect(hosted.exitCode).toBe(0);

    const oss = Bun.spawnSync(
      [
        "bash",
        "-c",
        `. "${join(scriptsDir, "wasmCargoFlags.sh")}" && wasm_cargo_build -p tearleads-wasm`,
      ],
      { env: { ...baseEnv, TEARLEADS_CORE_OSS: "1" } },
    );
    expect(oss.exitCode).toBe(0);

    const lines = readFileSync(logPath, "utf8").trim().split("\n");
    expect(lines).toEqual([
      "build --locked --release -p tearleads-wasm",
      "build --locked --release -p tearleads-wasm --no-default-features",
    ]);
  });

  test("buildNative and packageCliBinary forward --no-default-features when TEARLEADS_CORE_OSS=1", () => {
    const { binDir, logPath } = createCargoStub();
    const { PATH = "" } = process.env;
    const fakeTarget = join(binDir, "target");
    const env = {
      ...process.env,
      CARGO_TARGET_DIR: fakeTarget,
      PATH: `${binDir}:${PATH}`,
      STUB_CARGO_LOG: logPath,
      TEARLEADS_CORE_OSS: "1",
      TEARLEADS_CORE_USE_PREBUILT_WASM: "",
    };

    // Stub exits 0 without producing an output artifact; both scripts fail at
    // the post-build existence check right after invoking cargo.
    Bun.spawnSync(["bash", join(scriptsDir, "buildNative.sh")], { env });
    Bun.spawnSync(
      ["bash", join(scriptsDir, "packageCliBinary.sh"), "--out-dir", binDir],
      { env },
    );

    const lines = readFileSync(logPath, "utf8").trim().split("\n");
    expect(lines).toEqual([
      "build --locked --profile release-native -p tearleads-native --no-default-features",
      "build --locked --profile release-native -p tearleads-cli --no-default-features",
    ]);
  });
});
