import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { checkRoot } from "../../lib/checkRoot";
import {
  namedTests,
  postgresTestScript,
  scanPostgresTests,
} from "../postgresTests";
import { fixture } from "./fixture.testUtils";

const linter = resolve(import.meta.dir, "../lintPostgresTests.ts");

/** A lane script that runs one test in `shared` and then those in `api`. */
function laneScript(...apiTests: readonly string[]): string {
  return [
    "(cd packages/shared && bun test src/lock.pg.test.ts)",
    "# src/api/commented.pg.test.ts is named in a comment only.",
    "cd packages/api # not packages/shared: src/trailing.pg.test.ts",
    `exec bun test ${apiTests.join(" \\\n  ")}`,
    "",
  ].join("\n");
}

function lintFixture(script: string, files: readonly string[]) {
  const repo = fixture();
  try {
    repo.write(postgresTestScript, script);
    for (const path of files) repo.write(path, "");
    repo.git("add", ".");
    repo.write("packages/api/src/untracked.pg.test.ts", "");
    const result = Bun.spawnSync(
      [process.execPath, linter, "--check-root", repo.cwd],
      { cwd: repo.cwd, env: repo.env, stdout: "pipe", stderr: "pipe" },
    );
    return { code: result.exitCode, output: result.stderr.toString() };
  } finally {
    rmSync(repo.cwd, { recursive: true, force: true });
  }
}

function reportedPaths(output: string): string[] {
  return output.split("\n").filter((line) => line.startsWith("  "));
}

test("the Postgres lane runs every Postgres test of the repository", () => {
  const root = checkRoot(resolve(import.meta.dir, "../../.."));
  expect(scanPostgresTests(root)).toEqual({ missing: [], unlisted: [] });
});

test("names are read in the package that the script has changed into", () => {
  expect(namedTests(laneScript("src/a.pg.test.ts", "src/b.test.ts"))).toEqual([
    "packages/shared/src/lock.pg.test.ts",
    "packages/api/src/a.pg.test.ts",
    "packages/api/src/b.test.ts",
  ]);
});

test("a complete list passes", () => {
  const result = lintFixture(laneScript("src/a.pg.test.ts"), [
    "packages/shared/src/lock.pg.test.ts",
    "packages/api/src/a.pg.test.ts",
    "packages/api/src/ordinary.test.ts",
  ]);
  expect(result).toEqual({ code: 0, output: "" });
});

test("a test that the script leaves out or only mentions in a comment fails", () => {
  const { code, output } = lintFixture(laneScript("src/a.pg.test.ts"), [
    "packages/shared/src/lock.pg.test.ts",
    "packages/api/src/a.pg.test.ts",
    "packages/api/src/api/commented.pg.test.ts",
    // The same name as in the other package does not count for this one.
    "packages/api/src/lock.pg.test.ts",
  ]);
  expect(code).toBe(1);
  expect(reportedPaths(output)).toEqual([
    "  packages/api/src/api/commented.pg.test.ts",
    "  packages/api/src/lock.pg.test.ts",
  ]);
});

test("a name without a file fails", () => {
  const { code, output } = lintFixture(
    laneScript("src/a.pg.test.ts", "src/moved.pg.test.ts"),
    ["packages/shared/src/lock.pg.test.ts", "packages/api/src/a.pg.test.ts"],
  );
  expect(code).toBe(1);
  expect(reportedPaths(output)).toEqual([
    "  packages/api/src/moved.pg.test.ts",
  ]);
});
