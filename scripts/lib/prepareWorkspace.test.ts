import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = join(import.meta.dir, "prepareWorkspace.sh");
const repoRoot = resolve(import.meta.dir, "../..");

/**
 * Runs the helper from another directory with stub `bun`, `bunx` and `sleep`
 * on PATH. Each stub logs its working directory and arguments; `bun` fails
 * every install when `failInstall` is set, and `bunx` fails when `failBuild` is.
 */
function runPrepare({ failInstall = false, failBuild = false } = {}) {
  const bin = mkdtempSync(join(tmpdir(), "prepareWorkspace-"));
  const calls = join(bin, "calls.log");
  writeFileSync(calls, "");
  const stub = (name: string, fail: boolean) => {
    writeFileSync(
      join(bin, name),
      `#!/bin/sh\nprintf '%s %s %s\\n' "$(pwd -P)" ${name} "$*" >>"${calls}"\n${fail ? "exit 1" : "exit 0"}\n`,
    );
    chmodSync(join(bin, name), 0o755);
  };
  stub("bun", failInstall);
  stub("bunx", failBuild);
  stub("sleep", false);
  const { PATH: path = "" } = process.env;
  const result = Bun.spawnSync({
    cmd: ["sh", script],
    cwd: tmpdir(),
    env: { ...process.env, PATH: `${bin}:${path}` },
  });
  return {
    calls: readFileSync(calls, "utf8").trim().split("\n").filter(Boolean),
    exitCode: result.exitCode,
  };
}

const install = `${repoRoot} bun install --frozen-lockfile`;
const coreBuild = `${repoRoot} bunx --no-install turbo run build --filter=@tearleads/core`;

test("installs the locked dependencies, then builds core, at the repository root", () => {
  expect(runPrepare()).toEqual({ calls: [install, coreBuild], exitCode: 0 });
});

test("a failed install stops before the core build", () => {
  const backoff = (seconds: number) => `${repoRoot} sleep ${seconds}`;
  expect(runPrepare({ failInstall: true })).toEqual({
    calls: [install, backoff(15), install, backoff(30), install],
    exitCode: 1,
  });
});

test("a failed core build fails the helper", () => {
  expect(runPrepare({ failBuild: true })).toEqual({
    calls: [install, coreBuild],
    exitCode: 1,
  });
});
