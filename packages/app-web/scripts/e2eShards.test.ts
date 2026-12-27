import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { shardBrowsers } from "./e2eShardBrowsers";
import {
  assertNoPositionalFilters,
  extractShardArg,
  listAllSpecs,
  listedSpecFiles,
  loadE2eTimings,
  parseShardSpec,
  partitionE2eShards,
  specFileRegex,
} from "./e2eShards";
import { buildPlaywrightArgs, exitCodeFromSpawn } from "./runE2e";

const packageRoot = resolve(import.meta.dir, "..");

test("parseShardSpec validates bounds and format", () => {
  expect(parseShardSpec("1/4")).toEqual({ current: 1, total: 4 });
  expect(parseShardSpec("4/4")).toEqual({ current: 4, total: 4 });
  for (const invalid of ["", "0/4", "5/4", "1/0", "a/b", "1/4/2"]) {
    expect(() => parseShardSpec(invalid)).toThrow(/Invalid E2E shard/);
  }
});

test("extractShardArg strips --shard before -- and preserves other arguments", () => {
  expect(extractShardArg(["--reporter=dot", "--shard=2/4"])).toEqual({
    shard: "2/4",
    rest: ["--reporter=dot"],
  });
  expect(extractShardArg(["--shard", "3/4", "--workers=2"])).toEqual({
    shard: "3/4",
    rest: ["--workers=2"],
  });
  expect(extractShardArg(["--workers=2", "--", "--shard=1/4"])).toEqual({
    rest: ["--workers=2", "--", "--shard=1/4"],
  });
  expect(extractShardArg(["e2e/app.spec.ts"])).toEqual({
    rest: ["e2e/app.spec.ts"],
  });
  expect(() => extractShardArg(["--shard=1/4", "--shard=2/4"])).toThrow(
    /Duplicate --shard/,
  );
  expect(() => extractShardArg(["--shard"])).toThrow(/requires/);
});

test("assertNoPositionalFilters rejects spec paths alongside --shard while allowing option values", () => {
  expect(() =>
    assertNoPositionalFilters(["--reporter=dot", "--workers", "2"]),
  ).not.toThrow();
  expect(() =>
    assertNoPositionalFilters(["--project", "chromium", "--grep", "@smoke"]),
  ).not.toThrow();
  expect(() => assertNoPositionalFilters(["e2e/app.spec.ts"])).toThrow(
    /cannot be combined with --shard/,
  );
  expect(() => assertNoPositionalFilters(["-x", "e2e/app.spec.ts"])).toThrow(
    /cannot be combined with --shard/,
  );
  expect(() =>
    assertNoPositionalFilters(["--workers=2", "--", "e2e/app.spec.ts"]),
  ).toThrow(/cannot be combined with --shard/);
});

test("buildPlaywrightArgs places shard regexes before flags like --project", () => {
  expect(
    buildPlaywrightArgs({
      shardFiles: ["app.spec.ts"],
      rest: ["--project", "chromium"],
    }),
  ).toEqual(["[\\\\/]e2e[\\\\/]app\\.spec\\.ts$", "--project", "chromium"]);
  expect(buildPlaywrightArgs({ rest: ["e2e/app.spec.ts"] })).toEqual([
    "e2e/app.spec.ts",
  ]);
});

test("exitCodeFromSpawn returns non-zero when a child process is killed by a signal", () => {
  expect(exitCodeFromSpawn({ exitCode: 0, signalCode: null })).toBe(0);
  expect(exitCodeFromSpawn({ exitCode: 2, signalCode: null })).toBe(2);
  expect(exitCodeFromSpawn({ exitCode: null, signalCode: "SIGKILL" })).toBe(1);
  expect(exitCodeFromSpawn({ exitCode: null, signalCode: "SIGTERM" })).toBe(1);
});

test("listedSpecFiles merges projects per top-level spec file", () => {
  const entries = listedSpecFiles([
    {
      file: "settings-preview.spec.ts",
      suites: [
        {
          specs: [
            {
              tests: [{ projectName: "chromium" }, { projectName: "firefox" }],
            },
          ],
        },
      ],
    },
    {
      file: "app.spec.ts",
      specs: [{ tests: [{ projectName: "chromium" }] }],
    },
    {
      file: "settings-preview.spec.ts",
      specs: [{ tests: [{ projectName: "webkit" }] }],
    },
  ]);
  expect(
    entries.map((entry) => ({
      file: entry.file,
      projects: [...entry.projects].toSorted(),
    })),
  ).toEqual([
    { file: "app.spec.ts", projects: ["chromium"] },
    {
      file: "settings-preview.spec.ts",
      projects: ["chromium", "firefox", "webkit"],
    },
  ]);
});

test("partitionE2eShards balances durations, isolates cross-browser specs, and tolerates stale/unknown files", () => {
  const specs = [
    { file: "heavy-a.spec.ts", projects: new Set(["chromium"]) },
    { file: "heavy-b.spec.ts", projects: new Set(["chromium"]) },
    { file: "medium.spec.ts", projects: new Set(["chromium"]) },
    { file: "new-unrecorded.spec.ts", projects: new Set(["chromium"]) },
    {
      file: "cross.spec.ts",
      projects: new Set(["chromium", "firefox", "webkit"]),
    },
  ];
  const shards = partitionE2eShards({
    specs,
    timings: {
      "heavy-a.spec.ts": 90_000,
      "heavy-b.spec.ts": 80_000,
      "medium.spec.ts": 40_000,
      "cross.spec.ts": 50_000,
      "deleted-spec.spec.ts": 999_000,
    },
    total: 3,
    multiBrowserPenaltyMs: 30_000,
    unknownWeightMs: 15_000,
  });

  expect(shards).toHaveLength(3);
  const allAssigned = shards.flatMap((shard) => [...shard.files]);
  expect(allAssigned.toSorted()).toEqual(
    specs.map((spec) => spec.file).toSorted(),
  );
  // Shards 1 and 2 stay Chromium-only; cross-browser specs live only on shard 3.
  expect(shardBrowsers(shards[0]?.projects ?? new Set())).toEqual(["chromium"]);
  expect(shardBrowsers(shards[1]?.projects ?? new Set())).toEqual(["chromium"]);
  expect(shardBrowsers(shards[2]?.projects ?? new Set())).toEqual([
    "chromium",
    "firefox",
    "webkit",
  ]);
  expect(shards[2]?.files).toContain("cross.spec.ts");
});

test("live app-web E2E specs partition cleanly across 4 shards and match Playwright's filter exactly", () => {
  const specs = listAllSpecs(packageRoot);
  const timings = loadE2eTimings(packageRoot);
  expect(specs.length).toBeGreaterThan(0);
  expect(Object.keys(timings).length).toBeGreaterThan(0);

  const shards = partitionE2eShards({ specs, timings, total: 4 });
  const assigned = shards.flatMap((shard) => [...shard.files]);
  expect(new Set(assigned).size).toBe(assigned.length);
  expect(assigned.toSorted()).toEqual(specs.map((s) => s.file).toSorted());

  // Only shard 4/4 needs Firefox and WebKit; shards 1-3 remain Chromium-only.
  expect(shardBrowsers(shards[0]?.projects ?? new Set())).toEqual(["chromium"]);
  expect(shardBrowsers(shards[1]?.projects ?? new Set())).toEqual(["chromium"]);
  expect(shardBrowsers(shards[2]?.projects ?? new Set())).toEqual(["chromium"]);
  expect(shardBrowsers(shards[3]?.projects ?? new Set())).toEqual([
    "chromium",
    "firefox",
    "webkit",
  ]);

  // Every shard's estimated work stays within LPT's single-spec + install-penalty bound.
  const maxSpecMs = Math.max(
    ...specs.map((spec) => timings[spec.file] ?? 15_000),
  );
  const chromiumShardMs = shards.slice(0, 3).map((shard) => shard.estimatedMs);
  expect(
    Math.max(...chromiumShardMs) - Math.min(...chromiumShardMs),
  ).toBeLessThanOrEqual(maxSpecMs);
  const allShardMs = shards.map((shard) => shard.estimatedMs);
  expect(Math.max(...allShardMs) - Math.min(...allShardMs)).toBeLessThanOrEqual(
    50_000 + maxSpecMs,
  );

  // Confirm every shard's anchored regex list matches the exact same files in Playwright.
  const playwright = resolve(packageRoot, "node_modules/.bin/playwright");
  for (const shard of shards) {
    const res = Bun.spawnSync(
      [
        playwright,
        "test",
        "--list",
        "--reporter=json",
        ...shard.files.map(specFileRegex),
      ],
      { cwd: packageRoot, stdout: "pipe", stderr: "inherit" },
    );
    expect(res.exitCode).toBe(0);
    const listed = listedSpecFiles(
      (JSON.parse(res.stdout.toString()) as { suites: [] }).suites,
    );
    expect(listed.map((s) => s.file).toSorted()).toEqual(
      [...shard.files].toSorted(),
    );
  }
}, 45_000);
