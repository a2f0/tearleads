import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = join(import.meta.dir, "runRustCli.sh");
const REPO_ROOT = realpathSync(resolve(import.meta.dir, "..", ".."));

let root = "";
let binDir = "";
let caller = "";
let fakeCli = "";

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "run-rust-cli-test-")));
  binDir = join(root, "bin");
  caller = join(root, "my files");
  mkdirSync(binDir);
  mkdirSync(caller);
  fakeCli = join(root, "fake-tearleads");
  writeFileSync(
    fakeCli,
    `#!/bin/sh\nprintf 'cwd=%s\\n' "$PWD"\nprintf 'args='; for a in "$@"; do printf '[%s]' "$a"; done; echo\n`,
  );
  chmodSync(fakeCli, 0o755);

  writeFileSync(
    join(binDir, "cargo"),
    `#!/bin/sh\nprintf 'cargo'; for a in "$@"; do printf ' [%s]' "$a"; done; echo\nexit 42\n`,
  );
  chmodSync(join(binDir, "cargo"), 0o755);
});

afterAll(() => rmSync(root, { force: true, recursive: true }));

describe("runRustCli.sh", () => {
  test("honors TEARLEADS_CLI_BIN, preserves caller cwd, and forwards arguments verbatim", () => {
    const { INIT_CWD: _initCwd, PWD: _inherited, ...env } = process.env;
    const result = Bun.spawnSync(
      ["sh", SCRIPT, "backup", "My File.tbu", "--name=-dash", "--trace"],
      {
        cwd: caller,
        env: { ...env, TEARLEADS_CLI_BIN: fakeCli },
        stderr: "pipe",
        stdout: "pipe",
      },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim().split("\n")).toEqual([
      `cwd=${caller}`,
      "args=[backup][My File.tbu][--name=-dash][--trace]",
    ]);
  });

  test("restores INIT_CWD when invoked from the repo root via bun run", () => {
    const { PWD: _inherited, ...env } = process.env;
    const result = Bun.spawnSync(["sh", SCRIPT, "backup", "out.tbu"], {
      cwd: REPO_ROOT,
      env: { ...env, INIT_CWD: caller, TEARLEADS_CLI_BIN: fakeCli },
      stderr: "pipe",
      stdout: "pipe",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim().split("\n")).toEqual([
      `cwd=${caller}`,
      "args=[backup][out.tbu]",
    ]);
  });

  test("invokes quiet locked release-native cargo build by default when non-interactive", () => {
    const {
      PATH = "",
      PWD: _inherited,
      TEARLEADS_CLI_BIN: _bin,
      TEARLEADS_TRACE: _trace,
      ...env
    } = process.env;
    const result = Bun.spawnSync(["sh", SCRIPT, "--version"], {
      cwd: caller,
      env: { ...env, PATH: `${binDir}:${PATH}` },
      stderr: "pipe",
      stdout: "pipe",
    });
    expect(result.exitCode).toBe(42);
    expect(result.stdout.toString().trim()).toBe(
      `cargo [build] [--quiet] [--locked] [--profile] [release-native] [--manifest-path] [${REPO_ROOT}/packages/core/Cargo.toml] [-p] [tearleads-cli]`,
    );
  });

  test("omits --quiet when --trace or TEARLEADS_TRACE=1 is set and ignores --trace after --", () => {
    const {
      PATH = "",
      PWD: _inherited,
      TEARLEADS_CLI_BIN: _bin,
      TEARLEADS_TRACE: _trace,
      ...env
    } = process.env;
    const verboseCmd = `cargo [build] [--locked] [--profile] [release-native] [--manifest-path] [${REPO_ROOT}/packages/core/Cargo.toml] [-p] [tearleads-cli]`;
    const quietCmd = `cargo [build] [--quiet] [--locked] [--profile] [release-native] [--manifest-path] [${REPO_ROOT}/packages/core/Cargo.toml] [-p] [tearleads-cli]`;

    const viaFlag = Bun.spawnSync(["sh", SCRIPT, "--trace", "--version"], {
      cwd: caller,
      env: { ...env, PATH: `${binDir}:${PATH}` },
      stderr: "pipe",
      stdout: "pipe",
    });
    expect(viaFlag.exitCode).toBe(42);
    expect(viaFlag.stdout.toString().trim()).toBe(verboseCmd);

    const viaEnv = Bun.spawnSync(["sh", SCRIPT, "--version"], {
      cwd: caller,
      env: { ...env, PATH: `${binDir}:${PATH}`, TEARLEADS_TRACE: "1" },
      stderr: "pipe",
      stdout: "pipe",
    });
    expect(viaEnv.exitCode).toBe(42);
    expect(viaEnv.stdout.toString().trim()).toBe(verboseCmd);

    const afterDoubleDash = Bun.spawnSync(["sh", SCRIPT, "--", "--trace"], {
      cwd: caller,
      env: { ...env, PATH: `${binDir}:${PATH}` },
      stderr: "pipe",
      stdout: "pipe",
    });
    expect(afterDoubleDash.exitCode).toBe(42);
    expect(afterDoubleDash.stdout.toString().trim()).toBe(quietCmd);
  });
});
