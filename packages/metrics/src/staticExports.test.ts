import { describe, expect, test } from "bun:test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadApiSurfaceHistory } from "./apiSurface";
import { renderAllBadges, renderSvgBadge } from "./badges";
import { loadCodebaseLinesHistory } from "./codebaseLines";
import {
  loadCiTimingsSummary,
  loadDeliverySummary,
} from "./delivery/ciDelivery";
import { loadEngineWorkerLedger } from "./engineWorker";
import { loadEpochLedger } from "./epochs/epochs";
import { loadFormalVerificationHistory } from "./formal/formalVerification";
import { loadCodeHealthHistory } from "./health/codeHealth";
import { buildUnifiedMilestones, loadMilestoneRegistry } from "./milestones";
import { loadNightlyProbes } from "./probes/nightlyProbes";
import { assessCollectorFreshness, renderPulseOverview } from "./pulseOverview";
import { loadReviewsSummary } from "./reviews/reviews";
import { loadRustCoreBenchmarks } from "./rustCore";
import {
  assertPublicExportSafe,
  buildStaticDataExports,
  STATIC_EXPORT_SCHEMA_VERSION,
} from "./staticExports";

const srcDir = dirname(fileURLToPath(import.meta.url));
const resultsDir = resolve(srcDir, "..", "..", "performance", "results");
const dataDir = resolve(srcDir, "..", "data");
const fixturesDir = resolve(srcDir, "fixtures");

async function loadAllDatasets() {
  const [
    epochs,
    codebase,
    codeHealth,
    apiSurface,
    formal,
    rustCore,
    engineWorker,
    curatedMilestones,
    reviews,
    ciTimings,
    delivery,
    nightlyProbes,
  ] = await Promise.all([
    loadEpochLedger(resultsDir),
    loadCodebaseLinesHistory(resolve(dataDir, "codebaseLines.json")),
    loadCodeHealthHistory(resolve(dataDir, "codeHealth.json")),
    loadApiSurfaceHistory(resolve(dataDir, "apiSurface.json")),
    loadFormalVerificationHistory(resolve(dataDir, "formalVerification.json")),
    loadRustCoreBenchmarks(resolve(resultsDir, "rust-core/benchmarks.json")),
    loadEngineWorkerLedger(
      resolve(resultsDir, "engine-worker/benchmarks.json"),
    ),
    loadMilestoneRegistry(resolve(dataDir, "milestones.json")),
    loadReviewsSummary(resolve(fixturesDir, "reviewsSummaryV2.json")),
    loadCiTimingsSummary(resolve(fixturesDir, "ciTimings.json")),
    loadDeliverySummary(resolve(fixturesDir, "deliverySummary.json")),
    loadNightlyProbes(resolve(fixturesDir, "nightlyProbes.json")),
  ]);
  const milestones = buildUnifiedMilestones({
    curated: curatedMilestones,
    epochs,
    engineWorker,
  });
  return {
    epochs,
    codebase,
    codeHealth,
    apiSurface,
    formal,
    rustCore,
    engineWorker,
    milestones,
    reviews,
    ciTimings,
    delivery,
    nightlyProbes,
  };
}

describe("static JSON data exports & privacy fail-closed guard", () => {
  test("rejects forbidden keys and leaked local paths, emails, or secret prefixes", () => {
    expect(() =>
      assertPublicExportSafe({ ok: true, nested: [{ count: 1 }] }, "test"),
    ).not.toThrow();

    for (const key of [
      "secret",
      "token",
      "apiKey",
      "email",
      "machineId",
      "hostname",
      "branch",
      "localPath",
      "rawSnapshot",
    ]) {
      expect(() =>
        assertPublicExportSafe({ nested: { [key]: "value" } }, "root"),
      ).toThrow(/forbidden key/);
    }

    for (const badValue of [
      "/Users/alice/github/tearleads",
      "/home/runner/work/tearleads",
      "C:\\Users\\bob\\file.txt",
      "dev@example.com",
      "ghp_1234567890abcdef1234567890",
      "sk-1234567890abcdef123456",
      "-----BEGIN RSA PRIVATE KEY-----",
    ]) {
      expect(() => assertPublicExportSafe({ note: badValue }, "root")).toThrow(
        /Blocked public export/,
      );
    }
  });

  test("emits data/index.json and all allowlisted datasets without rawSnapshot", async () => {
    const all = await loadAllDatasets();
    const fullFiles = buildStaticDataExports({
      ...all,
      environment: "production",
      generatedAt: "2026-12-21T20:00:00.000Z",
    });

    const expectedPaths = [
      "data/index.json",
      "data/epochs.json",
      "data/codebase.json",
      "data/code-health.json",
      "data/api-surface.json",
      "data/formal.json",
      "data/rust-core.json",
      "data/engine-worker.json",
      "data/milestones.json",
      "data/reviews.json",
      "data/ci-timings.json",
      "data/delivery.json",
      "data/nightly-probes.json",
    ];
    for (const path of expectedPaths) {
      expect(fullFiles.has(path)).toBe(true);
    }

    const manifest = JSON.parse(fullFiles.get("data/index.json") ?? "{}");
    expect(manifest.schemaVersion).toBe(STATIC_EXPORT_SCHEMA_VERSION);
    expect(manifest.environment).toBe("production");
    expect(manifest.datasets).toHaveLength(expectedPaths.length - 1);
    for (const entry of manifest.datasets) {
      expect(fullFiles.has(entry.path.replace(/^\//u, ""))).toBe(true);
      expect(entry.recordCount).toBeGreaterThan(0);
    }

    const epochsJson = fullFiles.get("data/epochs.json") ?? "";
    expect(epochsJson).not.toContain("rawSnapshot");
    const parsedEpochs = JSON.parse(epochsJson);
    expect(parsedEpochs.checkpoints.length).toBe(all.epochs.checkpoints.length);

    // Minimal CI build omits optional feeds cleanly.
    const minimalFiles = buildStaticDataExports({
      environment: "staging",
      generatedAt: "2026-12-21T20:00:00.000Z",
      epochs: all.epochs,
      codebase: all.codebase,
      apiSurface: all.apiSurface,
      rustCore: all.rustCore,
      milestones: all.milestones,
    });
    expect(minimalFiles.has("data/index.json")).toBe(true);
    expect(minimalFiles.has("data/milestones.json")).toBe(true);
    expect(minimalFiles.has("data/reviews.json")).toBe(false);
    expect(minimalFiles.has("data/ci-timings.json")).toBe(false);
    expect(minimalFiles.has("data/delivery.json")).toBe(false);
    expect(minimalFiles.has("data/nightly-probes.json")).toBe(false);
    const minimalManifest = JSON.parse(
      minimalFiles.get("data/index.json") ?? "{}",
    );
    expect(minimalManifest.datasets.map((d: { id: string }) => d.id)).toEqual([
      "epochs",
      "codebase",
      "api-surface",
      "rust-core",
      "milestones",
    ]);
  });
});

describe("self-hosted SVG badges", () => {
  test("renders accessible XML-escaped SVG badges", () => {
    const svg = renderSvgBadge("API & <Core>", "104 'ok'", "#1f8a4c");
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toContain('role="img"');
    expect(svg).toContain(
      "<title>API &amp; &lt;Core&gt;: 104 &apos;ok&apos;</title>",
    );
    expect(svg).not.toContain("<Core>");
  });

  test("emits all 6 /badges/*.svg with live values or n/a when optional feeds are absent", async () => {
    const all = await loadAllDatasets();
    const fullBadges = renderAllBadges({
      apiSurface: all.apiSurface,
      formal: all.formal,
      engineWorker: all.engineWorker,
      ciTimings: all.ciTimings,
      reviews: all.reviews,
    });
    const badgePaths = [
      "badges/endpoints.svg",
      "badges/tla-models.svg",
      "badges/lean-theorems.svg",
      "badges/engine-wasm.svg",
      "badges/ci-p50.svg",
      "badges/review-runs.svg",
    ];
    for (const path of badgePaths) {
      const svg = fullBadges.get(path) ?? "";
      expect(svg).toContain("<svg ");
      expect(svg).toContain('role="img"');
      expect(svg).not.toContain(": n/a</title>");
    }
    expect(fullBadges.get("badges/engine-wasm.svg")).toContain("MiB");

    const minimalBadges = renderAllBadges({ apiSurface: all.apiSurface });
    expect(minimalBadges.size).toBe(6);
    expect(minimalBadges.get("badges/endpoints.svg")).not.toContain(": n/a");
    expect(minimalBadges.get("badges/tla-models.svg")).toContain(
      "TLA+ models: n/a",
    );
    expect(minimalBadges.get("badges/lean-theorems.svg")).toContain(
      "Lean theorems: n/a",
    );
    expect(minimalBadges.get("badges/engine-wasm.svg")).toContain(
      "engine WASM: n/a",
    );
    expect(minimalBadges.get("badges/ci-p50.svg")).toContain("CI p50: n/a");
    expect(minimalBadges.get("badges/review-runs.svg")).toContain(
      "review runs: n/a",
    );
  });
});

describe("Executive Pulse Overview & collector freshness", () => {
  test("classifies fresh vs stale (>48h lag) collector timestamps", () => {
    const fresh = assessCollectorFreshness(
      "2026-12-21T00:00:00.000Z",
      "2026-12-21T20:00:00.000Z",
    );
    expect(fresh.stale).toBe(false);
    expect(fresh.label).toBe("Dec 21, 2026");

    const stale = assessCollectorFreshness(
      "2026-12-18T00:00:00.000Z",
      "2026-12-21T12:00:00.000Z",
    );
    expect(stale.stale).toBe(true);
    expect(stale.lagHours).toBe(84);
    expect(stale.label).toBe("stale · 3d lag");
  });

  test("renders clickable domain cards, sparklines, and stale warning pills", async () => {
    const all = await loadAllDatasets();
    const html = renderPulseOverview({
      referenceIso: "2026-12-25T12:00:00.000Z",
      epochs: all.epochs,
      rustCore: all.rustCore,
      engineWorker: all.engineWorker,
      codebase: all.codebase,
      codeHealth: all.codeHealth,
      apiSurface: all.apiSurface,
      formal: all.formal,
      ciTimings: all.ciTimings,
      delivery: all.delivery,
      reviews: all.reviews,
    });
    expect(html).toContain('id="pulse-overview"');
    for (const domain of [
      "epochs",
      "core",
      "codebase",
      "health",
      "api",
      "formal",
      "ci",
      "reviews",
    ]) {
      expect(html).toContain(`data-pulse-domain="${domain}"`);
    }
    expect(html).toContain('data-stale="true"');
    expect(html).toContain('href="/data/index.json"');
    expect(html).toContain('href="/badges/endpoints.svg"');
    expect(html).toContain('class="sparkline"');
  });
});
