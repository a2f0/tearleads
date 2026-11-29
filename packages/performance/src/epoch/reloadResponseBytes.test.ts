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
import { parseReloadSection } from "./validateSnapshot";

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
