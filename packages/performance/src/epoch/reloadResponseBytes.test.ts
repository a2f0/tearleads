import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareSnapshots } from "./analyze";
import { extractReloadMetrics } from "./extractProbes";
import { formatEpochTrendsMarkdown } from "./markdown";
import {
  EPOCH_SCHEMA_VERSION,
  type EpochReloadRow,
  type EpochSnapshot,
} from "./schema";
import { parseReloadSection, parseRotationsSection } from "./validateSnapshot";

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0))
    await rm(dir, { recursive: true, force: true });
});

function reloadRow(medianResponseBytes?: number): EpochReloadRow {
  return {
    documents: 100,
    folders: 10,
    reload: "settled",
    medianRequests: 2,
    medianSettledMs: 180,
    medianApiStatements: 61,
    medianClientStatements: 400,
    ...(medianResponseBytes !== undefined ? { medianResponseBytes } : {}),
  };
}

function snapshot(id: string, reload: EpochReloadRow): EpochSnapshot {
  return {
    schemaVersion: EPOCH_SCHEMA_VERSION,
    epoch: 3,
    id,
    label: id,
    kind: "checkpoint",
    recordedAt: "2026-11-29T00:00:00Z",
    revision: "a".repeat(40),
    dirty: false,
    issues: [],
    runtime: { bun: "1.4.2", platform: "darwin", arch: "arm64", cpu: null },
    reload: [reload],
  };
}

test("extracts a reload's response bytes when its report counted them", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tearleads-reload-bytes-"));
  tempDirs.push(dir);
  const row = {
    documents: 100,
    folders: 10,
    reload: "settled",
    medianRequests: 2,
    medianSettledMs: 180,
    medianStatements: 61,
    medianLocalStatements: 400,
  };
  const report = (summary: unknown) =>
    JSON.stringify({
      scenario: "document-reload",
      status: "complete",
      summary,
    });
  const counted = join(dir, "counted.json");
  const earlier = join(dir, "earlier.json");
  const broken = join(dir, "broken.json");
  await writeFile(counted, report([{ ...row, medianResponseBytes: 71_238 }]));
  await writeFile(earlier, report([row]));
  await writeFile(broken, report([{ ...row, medianResponseBytes: "many" }]));

  expect(await extractReloadMetrics(counted)).toEqual([reloadRow(71_238)]);
  expect(await extractReloadMetrics(earlier)).toEqual([reloadRow()]);
  await expect(extractReloadMetrics(broken)).rejects.toThrow(
    /medianResponseBytes/,
  );
});

test("a stored snapshot keeps the bytes, and one without them still loads", () => {
  expect(parseReloadSection([reloadRow(71_238)], "snapshot")).toEqual([
    reloadRow(71_238),
  ]);
  expect(parseReloadSection([reloadRow()], "snapshot")).toEqual([reloadRow()]);
  expect(() =>
    parseReloadSection(
      [{ ...reloadRow(), medianResponseBytes: Number.NaN }],
      "snapshot",
    ),
  ).toThrow(/medianResponseBytes/);
});

test("compares settled reload bytes only when both snapshots have them", () => {
  const key = "reload.settled.responseBytes";
  const counted = compareSnapshots(
    snapshot("000", reloadRow(71_238)),
    snapshot("001", reloadRow(23_899)),
  ).metrics.find((metric) => metric.key === key);
  expect(counted).toMatchObject({
    before: 71_238,
    after: 23_899,
    verdict: "improved",
    dimension: "Reload",
  });

  const mixed = compareSnapshots(
    snapshot("000", reloadRow()),
    snapshot("001", reloadRow(23_899)),
  ).metrics.find((metric) => metric.key === key);
  expect(mixed).toBeUndefined();

  const trends = formatEpochTrendsMarkdown(
    {
      schemaVersion: EPOCH_SCHEMA_VERSION,
      epoch: 3,
      title: "Pass",
      startedAt: "2026-11-29T00:00:00Z",
      description: "Snapshots.",
      entries: [],
    },
    [snapshot("000", reloadRow()), snapshot("001", reloadRow(23_899))],
  );
  expect(trends).toContain("Response B");
  expect(trends).toContain("23,899");
});

test("keeps the bytes PostgreSQL returned, from a reload's measurements", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tearleads-reload-pg-bytes-"));
  tempDirs.push(dir);
  const row = {
    documents: 100,
    folders: 10,
    reload: "settled",
    medianRequests: 2,
    medianSettledMs: 180,
    medianStatements: 61,
    medianLocalStatements: 400,
  };
  const measurement = (reload: string, bytesReturned: number) => ({
    documents: 100,
    folders: 10,
    reload,
    database: { statements: 61, bytesReturned },
  });
  const path = join(dir, "reload.json");
  await writeFile(
    path,
    JSON.stringify({
      scenario: "document-reload",
      status: "complete",
      summary: [row, { ...row, reload: "first" }],
      measurements: [
        measurement("settled", 587_356),
        measurement("settled", 589_662),
        measurement("settled", 587_360),
        measurement("peer-edited", 1_856_218),
      ],
    }),
  );

  const [settled, first] = await extractReloadMetrics(path);
  // The median of the row's own samples; other reloads are not mixed in.
  expect(settled?.medianPgBytesReturned).toBe(587_360);
  // A row with no measurement of its own has no figure, not a zero.
  expect(first).not.toHaveProperty("medianPgBytesReturned");
});

test("a wider read shows in the bytes rows when no statement count moves", () => {
  const rotation = (medianPgBytesReturned?: number) => ({
    phase: "fresh-reader-hydration",
    rotations: 1,
    depth: 3,
    medianWallMs: 2_900,
    medianRequests: 57,
    maxConflicts: 0,
    medianPgStatements: 1_366,
    medianLocalSqlCalls: 3_264,
    ...(medianPgBytesReturned !== undefined ? { medianPgBytesReturned } : {}),
  });
  const before = {
    ...snapshot("000", {
      ...reloadRow(71_238),
      medianPgBytesReturned: 587_356,
    }),
    rotations: [rotation(12_416_472)],
  };
  const after = {
    ...snapshot("001", {
      ...reloadRow(71_238),
      medianPgBytesReturned: 589_662,
    }),
    rotations: [rotation(12_567_726)],
  };

  const verdicts = Object.fromEntries(
    compareSnapshots(before, after).metrics.map((metric) => [
      metric.key,
      metric.verdict,
    ]),
  );
  expect(verdicts).toMatchObject({
    "reload.settled.apiStatements": "unchanged",
    "reload.settled.pgBytesReturned": "regressed",
    "rotations.freshReader.pgBytesReturned": "regressed",
  });

  // A repeat's two bytes are not a change, and a side without bytes is skipped.
  const repeat = compareSnapshots(before, {
    ...snapshot("001", {
      ...reloadRow(71_238),
      medianPgBytesReturned: 587_358,
    }),
    rotations: [rotation()],
  }).metrics;
  expect(
    repeat.find((metric) => metric.key === "reload.settled.pgBytesReturned")
      ?.verdict,
  ).toBe("unchanged");
  expect(
    repeat.find(
      (metric) => metric.key === "rotations.freshReader.pgBytesReturned",
    ),
  ).toBeUndefined();

  expect(parseRotationsSection([rotation(12_416_472)], "snapshot")).toEqual([
    rotation(12_416_472),
  ]);
  expect(parseRotationsSection([rotation()], "snapshot")).toEqual([rotation()]);
});

test("the fresh reader's other ordering is not read as a wider read", () => {
  const rotation = (medianRequests: number, medianPgBytesReturned: number) => ({
    phase: "fresh-reader-hydration",
    rotations: 4,
    depth: 3,
    medianWallMs: 2_900,
    medianRequests,
    maxConflicts: 0,
    medianPgStatements: 1_370,
    medianLocalSqlCalls: 2_879,
    medianPgBytesReturned,
  });
  const verdictsAfter = (after: ReturnType<typeof rotation>) =>
    Object.fromEntries(
      compareSnapshots(
        {
          ...snapshot("000", reloadRow(23_899)),
          rotations: [rotation(57, 14_220_291)],
        },
        { ...snapshot("001", reloadRow(23_899)), rotations: [after] },
      ).metrics.map((metric) => [metric.key, metric.verdict]),
    );

  // One more policy read (45 KB from PostgreSQL) is the hydration's other
  // ordering: the request row shows it inside its noise, and the bytes of
  // two different orderings are not compared.
  const otherOrdering = verdictsAfter(rotation(58, 14_265_602));
  expect(otherOrdering["rotations.freshReader.requests"]).toBe("unchanged");
  // (`toHaveProperty` would read the dotted key as a path and always pass.)
  expect(Object.keys(otherOrdering)).not.toContain(
    "rotations.freshReader.pgBytesReturned",
  );

  // The same ordering returning 20 KB more is a wider read.
  expect(verdictsAfter(rotation(57, 14_240_291))).toMatchObject({
    "rotations.freshReader.requests": "unchanged",
    "rotations.freshReader.pgBytesReturned": "regressed",
  });

  // Two more requests are a change, not an ordering, and so are seven
  // fewer: their bytes are compared.
  expect(verdictsAfter(rotation(59, 14_310_000))).toMatchObject({
    "rotations.freshReader.requests": "regressed",
    "rotations.freshReader.pgBytesReturned": "regressed",
  });
  expect(verdictsAfter(rotation(50, 13_900_000))).toMatchObject({
    "rotations.freshReader.requests": "improved",
    "rotations.freshReader.pgBytesReturned": "improved",
  });
});
