import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadApiSurfaceHistory } from "./apiSurface";
import {
  assertCiTimingsFresh,
  assertDeliverySummaryFresh,
  loadCiTimingsSummary,
  loadDeliverySummary,
  loadOptionalCiTimingsSummary,
  loadOptionalDeliverySummary,
  loadOptionalNightlyProbesPlaceholder,
  parseCiTimingsSummary,
  parseDeliverySummary,
} from "./ciDelivery";
import {
  ciDeliverySubtitleClause,
  ciDeliveryTabLabel,
  renderCiDeliveryView,
} from "./ciDeliveryView";
import { loadCodebaseLinesHistory } from "./codebaseLines";
import { loadEpochLedger } from "./epochs";
import { loadRustCoreBenchmarks } from "./rustCore";
import { renderSite } from "./site";

const srcDir = dirname(fileURLToPath(import.meta.url));
const ciFixturePath = resolve(srcDir, "fixtures/ciTimings.json");
const deliveryFixturePath = resolve(srcDir, "fixtures/deliverySummary.json");
const reviewsFixturePath = resolve(srcDir, "fixtures/reviewsSummary.json");

function loadBaseInputs() {
  const perfDir = resolve(srcDir, "../../performance/results");
  return Promise.all([
    loadEpochLedger(perfDir),
    loadCodebaseLinesHistory(resolve(srcDir, "../data/codebaseLines.json")),
    loadApiSurfaceHistory(resolve(srcDir, "../data/apiSurface.json")),
    loadRustCoreBenchmarks(resolve(perfDir, "rust-core/benchmarks.json")),
  ]);
}

describe("ci-timings closed-schema loader", () => {
  test("parses fixture, rejects extra/missing/unsafe fields, and checks freshness", async () => {
    const ci = await loadCiTimingsSummary(ciFixturePath);
    expect(ci.repo).toBe("a2f0/tearleads");
    expect(ci.workflows).toHaveLength(3);
    expect(ci.workflows[0]?.totals.turbo?.hitRate).toBe(0.84);
    expect(ci.workflows[2]?.streaks).toHaveLength(2);

    expect(() => parseCiTimingsSummary({ ...ci, extraField: true })).toThrow(
      /Unexpected field 'root.extraField'/,
    );
    const { recentDays: _omitted, ...withoutRecent } = ci;
    expect(() => parseCiTimingsSummary(withoutRecent)).toThrow(
      /Missing field 'root.recentDays'/,
    );
    expect(() => parseCiTimingsSummary({ ...ci, schemaVersion: 2 })).toThrow(
      /Unsupported ci-timings schemaVersion/,
    );
    expect(() =>
      parseCiTimingsSummary({ ...ci, repo: "a2f0/private-repo" }),
    ).toThrow(/not an allowed public repo/);
    expect(() => parseCiTimingsSummary({ ...ci, recentDays: 0 })).toThrow(
      /positive integer/,
    );
    expect(() =>
      parseCiTimingsSummary({
        ...ci,
        workflows: [ci.workflows[0], ci.workflows[0]],
      }),
    ).toThrow(/Duplicate workflow/);

    const firstWf = ci.workflows[0];
    if (!firstWf) throw new Error("expected workflow fixture");
    expect(() =>
      parseCiTimingsSummary({
        ...ci,
        workflows: [{ ...firstWf, workflow: "../evil.yml" }],
      }),
    ).toThrow(/Invalid workflow filename/);
    expect(() =>
      parseCiTimingsSummary({
        ...ci,
        workflows: [
          {
            ...firstWf,
            lastToFinish: [{ lane: "feat/secret-branch", runs: 1, share: 1 }],
          },
        ],
      }),
    ).toThrow(/Invalid lane name/);
    expect(() =>
      parseCiTimingsSummary({
        ...ci,
        workflows: [
          {
            ...firstWf,
            lastToFinish: [
              { lane: "<script>alert(1)</script>", runs: 1, share: 1 },
            ],
          },
        ],
      }),
    ).toThrow(/Invalid lane name/);
    expect(() =>
      parseCiTimingsSummary({
        ...ci,
        workflows: [
          {
            ...firstWf,
            lastToFinish: [{ lane: "Lint", runs: 1, share: 1.5 }],
          },
        ],
      }),
    ).toThrow(/within \[0, 1\]/);
    expect(() =>
      parseCiTimingsSummary({
        ...ci,
        workflows: [
          {
            ...firstWf,
            totals: { ...firstWf.totals, rerunRate: -0.1 },
          },
        ],
      }),
    ).toThrow(/within \[0, 1\]/);
    expect(() =>
      parseCiTimingsSummary({
        ...ci,
        workflows: [
          {
            ...firstWf,
            firstRunDate: "2026-12-22",
            lastRunDate: "2026-12-20",
          },
        ],
      }),
    ).toThrow(/Date range inverted/);
    expect(() =>
      parseCiTimingsSummary({
        ...ci,
        workflows: [{ ...firstWf, daily: [...firstWf.daily].reverse() }],
      }),
    ).toThrow(/strictly ascending and unique/);

    const streakWf = ci.workflows[2];
    if (!streakWf) throw new Error("expected streak workflow fixture");
    expect(() =>
      parseCiTimingsSummary({
        ...ci,
        workflows: [
          {
            ...streakWf,
            streaks: [
              { ...streakWf.streaks[0], lastConclusion: "BAD CONCLUSION!" },
            ],
          },
        ],
      }),
    ).toThrow(/Invalid conclusion/);

    expect(() =>
      assertCiTimingsFresh(ci, 36, Date.parse("2026-12-22T12:00:00.000Z")),
    ).not.toThrow();
    expect(() =>
      assertCiTimingsFresh(ci, 36, Date.parse("2026-12-21T10:00:00.000Z")),
    ).toThrow(/in the future/);
    expect(() =>
      assertCiTimingsFresh(ci, 12, Date.parse("2026-12-22T12:00:00.000Z")),
    ).toThrow(/stale/);

    expect(await loadOptionalCiTimingsSummary(undefined)).toBeUndefined();
    expect(await loadOptionalCiTimingsSummary("  ")).toBeUndefined();
    await expect(
      loadOptionalCiTimingsSummary(
        ciFixturePath,
        "12",
        Date.parse("2026-12-22T12:00:00.000Z"),
      ),
    ).rejects.toThrow(/stale/);
  });
});

describe("delivery closed-schema loader", () => {
  test("parses fixture, rejects extra/missing/invalid fields, and checks freshness", async () => {
    const delivery = await loadDeliverySummary(deliveryFixturePath);
    expect(delivery.repo).toBe("a2f0/tearleads");
    expect(delivery.totals.mergedPrs).toBe(40);
    expect(delivery.traffic?.daily).toHaveLength(3);

    expect(() =>
      parseDeliverySummary({ ...delivery, privateNotes: "nope" }),
    ).toThrow(/Unexpected field 'root.privateNotes'/);
    expect(() =>
      parseDeliverySummary({ ...delivery, schemaVersion: 9 }),
    ).toThrow(/Unsupported delivery schemaVersion/);
    expect(() =>
      parseDeliverySummary({ ...delivery, repo: "a2f0/secret" }),
    ).toThrow(/not an allowed public repo/);
    expect(() =>
      parseDeliverySummary({
        ...delivery,
        sizeBuckets: delivery.sizeBuckets.slice(1),
      }),
    ).toThrow(/Expected 5 size buckets/);
    expect(() =>
      parseDeliverySummary({
        ...delivery,
        sizeBuckets: [...delivery.sizeBuckets].reverse(),
      }),
    ).toThrow(/Expected bucket 'xs'/);
    expect(() =>
      parseDeliverySummary({
        ...delivery,
        totals: {
          ...delivery.totals,
          sizes: { ...delivery.totals.sizes, xxl: 1 },
        },
      }),
    ).toThrow(/Unexpected field 'totals.sizes.xxl'/);
    expect(() =>
      parseDeliverySummary({
        ...delivery,
        totals: {
          ...delivery.totals,
          types: { ...delivery.totals.types, docs: 1 },
        },
      }),
    ).toThrow(/Unexpected field 'totals.types.docs'/);
    expect(() =>
      parseDeliverySummary({
        ...delivery,
        daily: [...delivery.daily].reverse(),
      }),
    ).toThrow(/strictly ascending and unique/);
    expect(
      parseDeliverySummary({ ...delivery, traffic: null }).traffic,
    ).toBeNull();

    expect(() =>
      assertDeliverySummaryFresh(
        delivery,
        36,
        Date.parse("2026-12-22T12:00:00.000Z"),
      ),
    ).not.toThrow();
    expect(() =>
      assertDeliverySummaryFresh(
        delivery,
        12,
        Date.parse("2026-12-22T12:00:00.000Z"),
      ),
    ).toThrow(/stale/);

    expect(await loadOptionalDeliverySummary(undefined)).toBeUndefined();
    await expect(
      loadOptionalDeliverySummary(
        deliveryFixturePath,
        "12",
        Date.parse("2026-12-22T12:00:00.000Z"),
      ),
    ).rejects.toThrow(/stale/);
  });

  test("nightly-probes placeholder validates JSON object and optional generatedAt freshness", async () => {
    expect(
      await loadOptionalNightlyProbesPlaceholder(undefined),
    ).toBeUndefined();
    const temp = mkdtempSync(join(tmpdir(), "nightly-probes-"));
    try {
      const validPath = resolve(temp, "valid.json");
      await Bun.write(
        validPath,
        JSON.stringify({ generatedAt: "2026-12-21T12:00:00.000Z", ok: true }),
      );
      expect(
        await loadOptionalNightlyProbesPlaceholder(
          validPath,
          "36",
          Date.parse("2026-12-22T00:00:00.000Z"),
        ),
      ).toEqual({ generatedAt: "2026-12-21T12:00:00.000Z", ok: true });
      await expect(
        loadOptionalNightlyProbesPlaceholder(
          validPath,
          "6",
          Date.parse("2026-12-22T00:00:00.000Z"),
        ),
      ).rejects.toThrow(/stale/);

      const arrayPath = resolve(temp, "array.json");
      await Bun.write(arrayPath, "[]");
      await expect(
        loadOptionalNightlyProbesPlaceholder(arrayPath),
      ).rejects.toThrow(/must be an object/);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});

describe("CI & Delivery static view and validateExternalFeed CLI", () => {
  test("renders full #ci tab, supports single-feed subsets, and omits tab when absent", async () => {
    const [[epochs, codebase, apiSurface, rustCore], ciTimings, delivery] =
      await Promise.all([
        loadBaseInputs(),
        loadCiTimingsSummary(ciFixturePath),
        loadDeliverySummary(deliveryFixturePath),
      ]);

    expect(ciDeliveryTabLabel(ciTimings, delivery)).toBe(
      "CI & Delivery (40 PRs)",
    );
    expect(ciDeliveryTabLabel(ciTimings, undefined)).toBe(
      "CI & Delivery (70 CI runs)",
    );
    expect(ciDeliverySubtitleClause(ciTimings, delivery)).toContain(
      "ci.yml p50 wall clock",
    );
    expect(ciDeliverySubtitleClause(ciTimings, delivery)).toContain(
      "40 merged PRs",
    );

    const rendered = renderSite({
      epochs,
      codebase,
      apiSurface,
      rustCore,
      ciTimings,
      delivery,
      environment: "production",
    });
    const html = rendered.get("index.html") ?? "";
    for (const id of [
      "tab-ci",
      "section-ci",
      "ci-kpis",
      "ci-wall-clock-panel",
      "ci-chart-wall-clock",
      "ci-chart-start-lag",
      "ci-workflows-table",
      "ci-critical-path-panel",
      "ci-last-to-finish-all",
      "ci-last-to-finish-recent",
      "ci-turbo-panel",
      "ci-turbo-table",
      "ci-flakiness-panel",
      "ci-chart-reruns",
      "ci-flakiness-table",
      "ci-streaks-panel",
      "ci-streaks-badges",
      "ci-streaks-table",
      "delivery-throughput-panel",
      "delivery-chart-prs",
      "delivery-chart-lead-time",
      "delivery-mix-panel",
      "delivery-sizes",
      "delivery-types",
      "delivery-traffic-panel",
      "delivery-chart-traffic",
      "delivery-traffic-weekly",
    ]) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain("core / Rust and WASM core");
    expect(html).toContain("Kani proofs");
    expect(html).toContain("Nightly libFuzzer");
    expect(html).toContain("84.0%");
    expect(html).not.toContain("fetch(");
    expect(rendered.has("sitemap.xml")).toBe(true);

    // CI-only with turbo=null renders informative note and omits delivery panels.
    const ciNoTurbo = parseCiTimingsSummary({
      ...ciTimings,
      workflows: ciTimings.workflows.map((wf) => ({
        ...wf,
        totals: { ...wf.totals, turbo: null },
      })),
    });
    const ciOnlyHtml = renderCiDeliveryView(ciNoTurbo, undefined);
    expect(ciOnlyHtml).toContain('id="ci-turbo-empty"');
    expect(ciOnlyHtml).not.toContain('id="delivery-throughput-panel"');

    // Delivery-only with traffic=null omits CI panels and traffic panel.
    const deliveryNoTraffic = parseDeliverySummary({
      ...delivery,
      traffic: null,
    });
    const deliveryOnlyHtml = renderCiDeliveryView(undefined, deliveryNoTraffic);
    expect(deliveryOnlyHtml).toContain('id="delivery-throughput-panel"');
    expect(deliveryOnlyHtml).not.toContain('id="ci-workflows-table"');
    expect(deliveryOnlyHtml).not.toContain('id="delivery-traffic-panel"');

    // Neither feed omits the tab cleanly.
    expect(renderCiDeliveryView(undefined, undefined)).toBe("");
    const without = renderSite({
      epochs,
      codebase,
      apiSurface,
      rustCore,
      environment: "staging",
    });
    expect(without.get("index.html") ?? "").not.toContain('id="tab-ci"');
    expect(without.has("sitemap.xml")).toBe(false);
  });

  test("validateExternalFeed.ts validates reviews, ci, delivery, and rejects broken feeds", () => {
    const script = resolve(srcDir, "..", "scripts", "validateExternalFeed.ts");
    const run = (args: readonly string[]) =>
      Bun.spawnSync([process.execPath, script, ...args], { stderr: "pipe" });
    expect(run(["reviews", reviewsFixturePath]).exitCode).toBe(0);
    expect(run(["ci", ciFixturePath]).exitCode).toBe(0);
    expect(run(["delivery", deliveryFixturePath]).exitCode).toBe(0);
    const badFeed = run(["unknown", ciFixturePath]);
    expect(badFeed.exitCode).toBe(1);
    expect(badFeed.stderr.toString()).toContain("Unsupported external feed");
    const wrongSchema = run(["ci", deliveryFixturePath]);
    expect(wrongSchema.exitCode).toBe(1);
    expect(wrongSchema.stderr.toString()).toContain("Unexpected field");
  });
});
