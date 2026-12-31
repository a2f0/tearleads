import { describe, expect, test } from "bun:test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEngineWorkerLedger } from "./engineWorker";
import { loadEpochLedger } from "./epochs/epochs";
import {
  buildUnifiedMilestones,
  loadMilestoneRegistry,
  MILESTONES_SCHEMA_VERSION,
  parseMilestoneRegistry,
  projectMilestonesToDates,
  renderMilestoneMarkersSvg,
} from "./milestones";

const srcDir = dirname(fileURLToPath(import.meta.url));
const milestonesPath = resolve(srcDir, "..", "data", "milestones.json");
const resultsDir = resolve(srcDir, "..", "..", "performance", "results");

describe("milestones registry", () => {
  test("loads committed milestones.json through the closed schema", async () => {
    const registry = await loadMilestoneRegistry(milestonesPath);
    expect(registry.schemaVersion).toBe(MILESTONES_SCHEMA_VERSION);
    expect(registry.milestones.length).toBeGreaterThanOrEqual(8);
    expect(registry.milestones.some((m) => m.pr === 4190)).toBe(true);
    expect(registry.milestones.some((m) => m.pr === 4207)).toBe(true);
    expect(registry.milestones.some((m) => m.pr === 4212)).toBe(true);
    expect(registry.milestones.some((m) => m.pr === 3967)).toBe(true);
    expect(registry.milestones.some((m) => m.pr === 1603)).toBe(true);
  });

  test("rejects unknown, missing, unsorted, duplicate, or unsafe fields", () => {
    const baseItem = {
      id: "alpha-event",
      date: "2026-12-01",
      label: "Alpha event",
      shortLabel: "Alpha",
      category: "architecture",
      pr: 100,
      description: "First event.",
    };
    const valid = { schemaVersion: 1, milestones: [baseItem] };
    expect(parseMilestoneRegistry(valid).milestones).toHaveLength(1);

    expect(() => parseMilestoneRegistry({ ...valid, extra: true })).toThrow(
      /Unexpected field 'root.extra'/,
    );
    expect(() =>
      parseMilestoneRegistry({ schemaVersion: 2, milestones: [] }),
    ).toThrow(/Unsupported milestones schemaVersion/);
    expect(() =>
      parseMilestoneRegistry({
        schemaVersion: 1,
        milestones: [{ ...baseItem, id: "Bad_ID" }],
      }),
    ).toThrow(/kebab-case/);
    expect(() =>
      parseMilestoneRegistry({
        schemaVersion: 1,
        milestones: [baseItem, baseItem],
      }),
    ).toThrow(/Duplicate milestone id/);
    expect(() =>
      parseMilestoneRegistry({
        schemaVersion: 1,
        milestones: [
          { ...baseItem, id: "second", date: "2026-12-05" },
          { ...baseItem, id: "first", date: "2026-12-01" },
        ],
      }),
    ).toThrow(/chronologically/);
    expect(() =>
      parseMilestoneRegistry({
        schemaVersion: 1,
        milestones: [{ ...baseItem, date: "2026-02-30" }],
      }),
    ).toThrow(/Invalid YYYY-MM-DD/);
    expect(() =>
      parseMilestoneRegistry({
        schemaVersion: 1,
        milestones: [{ ...baseItem, pr: 0 }],
      }),
    ).toThrow(/positive integer PR/);
    expect(() =>
      parseMilestoneRegistry({
        schemaVersion: 1,
        milestones: [{ ...baseItem, label: "<script>alert(1)</script>" }],
      }),
    ).toThrow(/Invalid text/);
    expect(() =>
      parseMilestoneRegistry({
        schemaVersion: 1,
        milestones: [{ ...baseItem, category: "unknown" }],
      }),
    ).toThrow(/Invalid category/);
  });

  test("combines curated milestones with epoch boundaries, engine-worker baseline, and tool transitions", async () => {
    const [curated, epochs, engineWorker] = await Promise.all([
      loadMilestoneRegistry(milestonesPath),
      loadEpochLedger(resultsDir),
      loadEngineWorkerLedger(
        resolve(resultsDir, "engine-worker/benchmarks.json"),
      ),
    ]);

    const unified = buildUnifiedMilestones({
      curated,
      epochs,
      engineWorker,
      toolTransitions: [
        {
          id: "agent-tool-0-1-104",
          date: "2026-12-18",
          label: "agent-tool 0.1.104 pin",
          shortLabel: "at 0.1.104",
          description: "Adopted agent-tool 0.1.104 across collectors.",
        },
        // Duplicate of a curated ID should be ignored (curated wins).
        {
          id: "rust-engine-vaults-cutover",
          date: "2026-12-14",
          label: "Duplicate derived",
          shortLabel: "Dup",
          description: "Should not override curated.",
        },
      ],
    });

    for (let i = 1; i < unified.length; i++) {
      expect((unified[i]?.date ?? "") >= (unified[i - 1]?.date ?? "")).toBe(
        true,
      );
    }
    expect(
      unified.some((m) => m.id === "epoch-2-start" && m.source === "derived"),
    ).toBe(true);
    expect(
      unified.some(
        (m) => m.id === "engine-worker-baseline" && m.source === "derived",
      ),
    ).toBe(true);
    expect(
      unified.some(
        (m) => m.id === "agent-tool-0-1-104" && m.category === "tooling",
      ),
    ).toBe(true);
    const curatedCutover = unified.filter(
      (m) => m.id === "rust-engine-vaults-cutover",
    );
    expect(curatedCutover).toHaveLength(1);
    expect(curatedCutover[0]?.source).toBe("curated");
  });

  test("projects milestones onto date spans, groups same-day events, and renders SVG overlays", () => {
    const milestones = [
      {
        id: "before-span",
        date: "2026-11-01",
        label: "Before span",
        shortLabel: "Before",
        category: "architecture" as const,
        pr: 1,
        description: "Outside.",
        source: "curated" as const,
      },
      {
        id: "mid-a",
        date: "2026-12-05",
        label: "Mid event A",
        shortLabel: "Mid A",
        category: "performance" as const,
        pr: 10,
        description: "First on Dec 5.",
        source: "curated" as const,
      },
      {
        id: "mid-b",
        date: "2026-12-05",
        label: "Mid event B",
        shortLabel: "Mid B",
        category: "performance" as const,
        pr: 11,
        description: "Second on Dec 5.",
        source: "curated" as const,
      },
    ];
    const dates = ["2026-12-01", "2026-12-04", "2026-12-06", "2026-12-10"];
    const projected = projectMilestonesToDates(dates, milestones);
    expect(projected).toHaveLength(1);
    expect(projected[0]?.date).toBe("2026-12-05");
    expect(projected[0]?.milestones).toHaveLength(2);
    // Dec 5 sits halfway between index 1 (Dec 4) and index 2 (Dec 6) out of 3 intervals -> 1.5 / 3 = 0.5.
    expect(projected[0]?.fraction).toBeCloseTo(0.5, 6);

    const svg = renderMilestoneMarkersSvg(dates, milestones, {
      padLeft: 10,
      padTop: 18,
      innerW: 740,
      innerH: 166,
    });
    expect(svg).toContain('class="ms-markers"');
    expect(svg).toContain('data-ms-date="2026-12-05"');
    expect(svg).toContain("Mid A +1");
    expect(svg).toContain("PR #10");
    expect(svg).toContain("PR #11");
    expect(svg).not.toContain("Before span");

    expect(
      renderMilestoneMarkersSvg(["2026-12-20", "2026-12-21"], milestones, {
        padLeft: 10,
        padTop: 18,
        innerW: 740,
        innerH: 166,
      }),
    ).toBe("");
  });
});
