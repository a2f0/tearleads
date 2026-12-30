import { afterEach } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const baselinePath = "scripts/checks/sourceShapeBaseline.json";
export const cleanSource = "export const value = 1;\n";
export const suppressedSource = ["//", " @ts-ignore\n", cleanSource].join("");
export const emptyBaseline = {
  directoryFileCounts: {},
  fileSizes: {},
  rustNonWireValueParams: {},
  suppressions: {},
  approvedStarExports: {},
};
const checker = resolve(import.meta.dir, "../lintSourceShape.ts");

/**
 * The environment for Git and checker subprocesses in a fixture. Hooks export
 * Git variables for the caller's checkout; nested fixtures must never use that
 * checkout's index, worktree, or object database.
 */
export function isolatedGitEnv(): Record<string, string | undefined> {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
    ),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
  };
}

export function fixture(parent = tmpdir()) {
  const cwd = mkdtempSync(join(parent, "tearleads-static-analysis-"));
  const env = isolatedGitEnv();
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
      { cwd, env, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
    ).trim();
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), content);
  };
  const baseline = (value: unknown) =>
    write(baselinePath, `${JSON.stringify(value)}\n`);
  const commit = () => {
    git("add", ".");
    git("commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  const scan = (...args: string[]) => {
    const result = Bun.spawnSync(
      [process.execPath, checker, "--check-root", cwd, ...args],
      {
        cwd,
        env,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    return {
      code: result.exitCode,
      output: result.stdout.toString() + result.stderr.toString(),
    };
  };
  git("init", "-q");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  baseline(emptyBaseline);
  return { cwd, env, git, write, baseline, commit, scan };
}

export function createFixtureSuite() {
  const fixtures: ReturnType<typeof fixture>[] = [];
  afterEach(() => {
    for (const repo of fixtures.splice(0))
      rmSync(repo.cwd, { recursive: true, force: true });
  });
  return () => {
    const repo = fixture();
    fixtures.push(repo);
    return repo;
  };
}
