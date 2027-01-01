import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runEpochCommand } from "./command";
import { useEpochTempDir, writeSamplePlansReport } from "./epochTestFixtures";
import { parseEpochOptions } from "./options";

const makeTempDir = useEpochTempDir("tearleads-epoch-annotate-");

async function recordedLedger() {
  const dir = await makeTempDir();
  const resultsDir = join(dir, "results");
  const out: string[] = [];
  const host = {
    repoRoot: dir,
    resultsDir,
    print: (line: string) => out.push(line),
  };
  const plans = async (name: string, sortQueries: number) => {
    const path = join(dir, name);
    await writeSamplePlansReport(path, {
      sortQueries,
      planned: 25,
      skipped: 0,
    });
    return path;
  };
  const record = (id: string, path: string, more: readonly string[] = []) =>
    runEpochCommand(
      ["record", "--id", id, "--label", id, "--plans", path, ...more],
      host,
    );
  expect(await record("000-baseline", await plans("p0.json", 3))).toBe(0);
  expect(
    await record("001-step", await plans("p1.json", 1), [
      "--issues",
      "7",
      "--notes",
      "first note",
    ]),
  ).toBe(0);
  const read = async (file: string) =>
    readFile(join(resultsDir, "epoch-2", file), "utf8");
  return { host, out, read };
}

test("annotate sets a recorded snapshot's pull request and leaves its measurements", async () => {
  const { host, out, read } = await recordedLedger();
  const before = JSON.parse(await read("snapshots/001-step.json"));
  const otherBefore = await read("snapshots/000-baseline.json");

  expect(
    await runEpochCommand(["annotate", "--id", "001-step", "--pr", "42"], host),
  ).toBe(0);
  expect(out.at(-1)).toContain("Annotated Epoch 2 snapshot '001-step'");

  const text = await read("snapshots/001-step.json");
  const after = JSON.parse(text);
  // Only the pull request is new: the measurements, revision, date, issues,
  // and notes are the recorded ones.
  expect(after).toEqual({ ...before, pr: 42 });
  // In the place `record --pr` writes it, so the file reads the same.
  expect(Object.keys(after).slice(7, 10)).toEqual(["dirty", "pr", "issues"]);
  expect(await read("snapshots/000-baseline.json")).toBe(otherBefore);

  const manifest = JSON.parse(await read("manifest.json"));
  expect(manifest.entries).toMatchObject([
    { id: "000-baseline", seq: 0 },
    { id: "001-step", seq: 1, pr: 42, issues: [7], notes: "first note" },
  ]);
  expect(manifest.entries[0]).not.toHaveProperty("pr");
  expect(await read("TRENDS.md")).toContain("| #42 |");
});

test("annotate replaces the notes and issues it is given", async () => {
  const { host, read } = await recordedLedger();
  expect(
    await runEpochCommand(
      [
        "annotate",
        "--id",
        "001-step",
        "--notes",
        "what moved, and why",
        "--issues",
        "#12,9",
      ],
      host,
    ),
  ).toBe(0);
  const after = JSON.parse(await read("snapshots/001-step.json"));
  expect(after.notes).toBe("what moved, and why");
  expect(after.issues).toEqual([9, 12]);
  expect(after).not.toHaveProperty("pr");
  expect(await read("TRENDS.md")).toContain("what moved, and why");
  expect(await read("TRENDS.md")).not.toContain("first note");
});

test("annotate refuses a snapshot that was never recorded, and a call that changes nothing", async () => {
  const { host, read } = await recordedLedger();
  const manifest = await read("manifest.json");
  await expect(
    runEpochCommand(["annotate", "--id", "009-missing", "--pr", "42"], host),
  ).rejects.toThrow("has no snapshot '009-missing'");
  expect(await read("manifest.json")).toBe(manifest);

  const invalidCases: readonly (readonly [readonly string[], string])[] = [
    [
      ["annotate", "--id", "001-step"],
      "annotate needs --pr, --issues, --notes, --agent, or --effort.",
    ],
    [
      ["annotate", "--id", "001-step", "--notes", "  "],
      "--notes must not be empty.",
    ],
    [
      ["annotate", "--id", "001-step", "--agent", "  "],
      "--agent must not be empty.",
    ],
    [
      ["annotate", "--id", "001-step", "--effort", "  "],
      "--effort must not be empty.",
    ],
    [["annotate", "--pr", "42"], "--id is required."],
    [
      ["annotate", "--id", "001-step", "--pr", "0"],
      "--pr must be a positive integer.",
    ],
    [
      ["annotate", "--id", "001-step", "--label", "x"],
      "Unknown option: --label",
    ],
  ];
  for (const [args, message] of invalidCases) {
    expect(() => parseEpochOptions(args)).toThrow(message);
  }
  // Repeated, --issues adds to the list, as it does for record.
  expect(
    parseEpochOptions([
      "annotate",
      "--id",
      "a",
      "--issues",
      "9",
      "--issues",
      "#3,9",
    ]),
  ).toEqual({ mode: "annotate", id: "a", issues: [3, 9] });
  expect(
    parseEpochOptions(["annotate", "--epoch", "3", "--id", "a", "--pr", "5"]),
  ).toEqual({ mode: "annotate", epoch: 3, id: "a", pr: 5 });
});

test("annotate leaves a snapshot holding fields it does not read", async () => {
  const { host, read } = await recordedLedger();
  const path = join(host.resultsDir, "epoch-2/snapshots/001-step.json");
  const withExtra = `${JSON.stringify(
    { ...JSON.parse(await read("snapshots/001-step.json")), later: [1, 2] },
    null,
    2,
  )}\n`;
  await writeFile(path, withExtra);
  const manifest = await read("manifest.json");

  await expect(
    runEpochCommand(["annotate", "--id", "001-step", "--pr", "42"], host),
  ).rejects.toThrow("holds fields this version does not read");
  expect(await read("snapshots/001-step.json")).toBe(withExtra);
  expect(await read("manifest.json")).toBe(manifest);
});

test("record and annotate persist agent and effort in snapshots, manifests, and trends", async () => {
  const { host, read } = await recordedLedger();
  const recordedPlansPath = join(host.repoRoot, "p2.json");
  await writeSamplePlansReport(recordedPlansPath, {
    sortQueries: 0,
    revision: "b".repeat(40),
    planned: 25,
    skipped: 0,
  });
  expect(
    await runEpochCommand(
      [
        "record",
        "--id",
        "002-recorded",
        "--label",
        "002-recorded",
        "--plans",
        recordedPlansPath,
        "--agent",
        "Claude Opus 4.7",
        "--effort",
        "High",
      ],
      host,
    ),
  ).toBe(0);
  expect(JSON.parse(await read("snapshots/002-recorded.json"))).toMatchObject({
    id: "002-recorded",
    agent: "Claude Opus 4.7",
    effort: "high",
  });

  expect(
    await runEpochCommand(
      [
        "annotate",
        "--id",
        "001-step",
        "--agent",
        "Gemini 4 Neon",
        "--effort",
        "High",
      ],
      host,
    ),
  ).toBe(0);
  const afterAgent = JSON.parse(await read("snapshots/001-step.json"));
  expect(afterAgent.agent).toBe("Gemini 4 Neon");
  expect(afterAgent.effort).toBe("high");

  // A subsequent annotate for --pr keeps agent and effort intact.
  expect(
    await runEpochCommand(["annotate", "--id", "001-step", "--pr", "55"], host),
  ).toBe(0);
  const afterPr = JSON.parse(await read("snapshots/001-step.json"));
  expect(afterPr).toMatchObject({
    pr: 55,
    agent: "Gemini 4 Neon",
    effort: "high",
  });

  const manifest = JSON.parse(await read("manifest.json"));
  expect(manifest.entries[1]).toMatchObject({
    id: "001-step",
    pr: 55,
    agent: "Gemini 4 Neon",
    effort: "high",
  });
  expect(manifest.entries[2]).toMatchObject({
    id: "002-recorded",
    agent: "Claude Opus 4.7",
    effort: "high",
  });
  expect(manifest.entries[0]).not.toHaveProperty("agent");
  const trends = await read("TRENDS.md");
  const normalizedTrends = trends.replace(/\s+/gu, " ");
  expect(trends).toContain("| Agent |");
  expect(trends).toContain("| Gemini 4 Neon (high) |");
  expect(trends).toContain("| Claude Opus 4.7 (high) |");
  expect(normalizedTrends).toContain("Agent: Gemini 4 Neon (high).");
  expect(normalizedTrends).toContain("Agent: Claude Opus 4.7 (high).");

  // Storage rejects empty agent/effort strings on disk so manifest and snapshot stay strict.
  const snapPath = join(host.resultsDir, "epoch-2/snapshots/001-step.json");
  await writeFile(
    snapPath,
    `${JSON.stringify({ ...afterPr, agent: "  " }, null, 2)}\n`,
  );
  await expect(
    runEpochCommand(["annotate", "--id", "001-step", "--pr", "56"], host),
  ).rejects.toThrow("field 'agent' must not be empty");
});

test("annotate --pr preserves recorded JSON key order across nested snapshot sections", async () => {
  const { host, read } = await recordedLedger();
  const snapPath = join(host.resultsDir, "epoch-2/snapshots/001-step.json");
  const { plans, ...baseWithoutPlans } = JSON.parse(
    await read("snapshots/001-step.json"),
  ) as Record<string, unknown>;
  const fullSnapshot = {
    ...baseWithoutPlans,
    inventory: {
      postgres: {
        tables: 50,
        columns: 400,
        indexes: 120,
        migrations: 12,
        duplicateIndexes: 1,
        unreadTables: 0,
        unreadColumns: 0,
      },
      sqlite: {
        totalTables: 40,
        sdkTables: 35,
        appProjectionTables: 5,
        columns: 300,
        indexes: 60,
        duplicateIndexes: 0,
        unreadTables: 0,
        unreadColumns: 0,
      },
      openapi: {
        paths: 80,
        operations: 90,
        distinctResponseFields: 300,
        unreadResponseFieldLeads: 0,
        unreadFields: [],
      },
      canaries: {
        budgetAssertions: 15,
        driftedPhases: 0,
        maxHeadroom: 0,
        totalHeadroom: 0,
      },
    },
    canaries: {
      canaryCount: 1,
      wallMs: 2000,
      requests: 10,
      requestBytes: 400,
      responseBytes: 800,
      redundantBytes: 40,
      echoBytes: 20,
      redeliveredBytes: 10,
      reDownloadedUploadBytes: 10,
      exactHeadRereads: 1,
      manifestCitations: 50,
      wsHints: 2,
      apiStatements: 100,
      apiTxStatements: 60,
      apiLockHoldStatements: 40,
      apiSameKeyRepeats: 5,
      apiPureReadRepeats: 2,
      clientSqlStatements: 200,
      clientSqlInLock: 100,
      clientSqlDurationMs: 50,
      clientSqlMutations: 20,
      clientSqlTxControls: 30,
      clientSqlMaxHoldMs: 10,
      clientSqlMaxWaitMs: 5,
      topApiRoutes: [],
      topClientQueries: [],
      byCanary: [
        {
          canary: "Alpha",
          wallMs: 2000,
          requests: 10,
          requestBytes: 400,
          responseBytes: 800,
          redundantBytes: 40,
          exactHeadRereads: 1,
          apiStatements: 100,
          apiTxStatements: 60,
          apiPureReadRepeats: 2,
          clientSqlStatements: 200,
          clientSqlMaxHoldMs: 10,
        },
      ],
    },
    plans,
    rotations: [
      {
        phase: "group-shrink",
        rotations: 10,
        depth: 3,
        medianWallMs: 50,
        medianRequests: 4,
        maxConflicts: 0,
        medianPgStatements: 80,
        medianLocalSqlCalls: 120,
      },
    ],
    baselines: [
      {
        phase: "first-unlink-rotate",
        sizeMiB: 10,
        race: false,
        baselineMode: "full",
        medianWallMs: 200,
        medianRequests: 12,
        maxConflicts: 0,
        medianPgStatements: 140,
        medianLocalSqlCalls: 220,
        peakRssDeltaMiB: 30,
      },
    ],
  };
  const beforeText = `${JSON.stringify(fullSnapshot, null, 2)}\n`;
  await writeFile(snapPath, beforeText);

  expect(
    await runEpochCommand(["annotate", "--id", "001-step", "--pr", "77"], host),
  ).toBe(0);

  const afterText = await read("snapshots/001-step.json");
  const expectedText = beforeText.replace(
    '  "dirty": false,\n',
    '  "dirty": false,\n  "pr": 77,\n',
  );
  expect(afterText).toBe(expectedText);
});
