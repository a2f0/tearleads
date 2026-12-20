import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A `*.pg.test.ts` file skips itself without a real server, and only
 * `test:postgres-concurrency` has one. That script names its files, so one it
 * leaves out passes everywhere and runs nowhere. A name without a file is
 * reported too: the test moved, and the script no longer runs it.
 */
export const postgresTestScript = "scripts/checks/testPostgresConcurrency.sh";

/**
 * The test files a lane script names, as repository paths. The script changes
 * into a package and names the files relative to it; comments name none.
 */
export function namedTests(script: string): string[] {
  const named: string[] = [];
  let directory = "";
  for (const line of script.split("\n")) {
    const command = line.replace(/(^|\s)#.*$/, "");
    for (const [, entered, file] of command.matchAll(
      /\bcd (packages\/[\w-]+)|(?<![\w/.-])(src\/[\w./-]+\.test\.ts)\b/g,
    )) {
      if (entered) directory = entered;
      if (file) named.push(`${directory}/${file}`);
    }
  }
  return named;
}

export interface PostgresTestDrift {
  /** Tracked Postgres tests the script does not run. */
  readonly unlisted: readonly string[];
  /** Names in the script without a tracked file. */
  readonly missing: readonly string[];
}

// Git inherits this process's environment: callers pass a root from checkRoot,
// which drops a hook's GIT_* variables so Git reads that checkout.
export function scanPostgresTests(root: string): PostgresTestDrift {
  const tracked = execFileSync("git", ["ls-files", "-z", "packages"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter(Boolean);
  const named = namedTests(
    readFileSync(join(root, postgresTestScript), "utf8"),
  );
  const namedPaths = new Set(named);
  const trackedPaths = new Set(tracked);
  return {
    unlisted: tracked.filter(
      (path) => path.endsWith(".pg.test.ts") && !namedPaths.has(path),
    ),
    missing: named.filter((path) => !trackedPaths.has(path)),
  };
}
