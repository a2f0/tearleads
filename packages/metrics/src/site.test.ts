import { describe, expect, test } from "bun:test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadApiSurfaceHistory } from "./apiSurface";
import { buildClientScript } from "./clientScript";
import {
  CODEBASE_LINES_SCHEMA_VERSION,
  loadCodebaseLinesHistory,
} from "./codebaseLines";
import { buildCodebaseClientPayload, renderCodebaseView } from "./codebaseView";
import { loadEngineWorkerLedger } from "./engineWorker";
import { loadEpochLedger } from "./epochs/epochs";
import { loadFormalVerificationHistory } from "./formal/formalVerification";
import { loadCodeHealthHistory } from "./health/codeHealth";
import { loadMilestoneRegistry } from "./milestones";
import { largestDaysChart, sumSelectedSeries } from "./pageLogic";
import { loadNightlyProbes } from "./probes/nightlyProbes";
import { loadRustCoreBenchmarks } from "./rustCore";
import { renderSite } from "./site";
import {
  formatNumber,
  PRODUCTION_ORIGIN,
  parseDeployEnvironment,
  STAGING_ROBOTS_HEADER,
} from "./web";

const srcDir = dirname(fileURLToPath(import.meta.url));
const resultsDir = resolve(srcDir, "..", "..", "performance", "results");
const rustCoreBenchmarksPath = resolve(
  resultsDir,
  "rust-core",
  "benchmarks.json",
);
const codebaseLinesPath = resolve(srcDir, "..", "data", "codebaseLines.json");
const codeHealthPath = resolve(srcDir, "..", "data", "codeHealth.json");
const apiSurfacePath = resolve(srcDir, "..", "data", "apiSurface.json");
const formalPath = resolve(srcDir, "..", "data", "formalVerification.json");
const milestonesPath = resolve(srcDir, "..", "data", "milestones.json");

async function loadSiteInputs() {
  const [epochs, codebase, codeHealth, apiSurface, rustCore, milestones] =
    await Promise.all([
      loadEpochLedger(resultsDir),
      loadCodebaseLinesHistory(codebaseLinesPath),
      loadCodeHealthHistory(codeHealthPath),
      loadApiSurfaceHistory(apiSurfacePath),
      loadRustCoreBenchmarks(rustCoreBenchmarksPath),
      loadMilestoneRegistry(milestonesPath),
    ]);
  return { epochs, codebase, codeHealth, apiSurface, rustCore, milestones };
}

describe("renderSite", () => {
  test("renders production metadata, sitemap, and cache headers without noindex", async () => {
    const inputs = await loadSiteInputs();
    const { epochs, apiSurface } = inputs;
    const files = renderSite({ ...inputs, environment: "production" });

    const html = files.get("index.html") ?? "";
    expect(html).toContain(
      `<link rel="canonical" href="${PRODUCTION_ORIGIN}/">`,
    );
    expect(html).toContain(`content="${PRODUCTION_ORIGIN}/og-image.png"`);
    expect(html).not.toContain('name="robots" content="noindex');
    expect(html).toContain("Performance Epochs");
    expect(html).toContain("Rust / WASM Core");
    expect(html).toContain('id="tab-core"');
    expect(html).toContain('id="core-before-after"');
    expect(html).toContain("Codebase (");
    expect(html).toContain('id="view-lines"');
    expect(html).toContain('id="view-health"');
    expect(html).toContain('id="ch-chart-tests"');
    expect(html).toContain('id="health-duplication"');
    expect(html).toContain('id="health-dependencies"');
    expect(html).toContain('id="health-footprint"');
    expect(html.match(/<div class="section-codebase">/g)).toHaveLength(1);
    expect(html).not.toContain('id="epochs-data"');
    expect(html.match(/data-insp-cp="/g)).toHaveLength(
      epochs.checkpoints.length,
    );
    expect(html).toContain('id="codebase-data"');
    expect(html).toContain('id="cb-languages-over-time"');
    expect(html).toContain('id="cb-chart-languages"');
    expect(html.match(/<h3>Wire waste breakdown<\/h3>/g)).toHaveLength(
      epochs.epochs.length + 1,
    );
    expect(html.match(/<h3>Top API DB hotspots over time<\/h3>/g)).toHaveLength(
      epochs.epochs.length + 1,
    );
    expect(html).toContain('id="cb-cleanup-passes"');
    expect(html).toContain("https://github.com/a2f0/tearleads/pull/2080");
    const latestApiDay = apiSurface.days.at(-1);
    expect(html).toContain('id="tab-api"');
    expect(html).toContain(
      `<label for="tab-api" class="primary-tab">API Surface (${formatNumber(latestApiDay?.endpoints ?? 0)} endpoints)</label>`,
    );
    expect(html).toContain('id="api-chart-endpoints"');
    expect(html).toContain('id="api-changes"');
    expect(html).not.toContain('id="tab-ci"');
    expect(html).not.toContain('id="section-ci"');
    expect(html).toContain(
      `${formatNumber(latestApiDay?.endpoints ?? 0)} API endpoints as of`,
    );

    const sitemap = files.get("sitemap.xml") ?? "";
    expect(sitemap).toContain(`<loc>${PRODUCTION_ORIGIN}/</loc>`);

    const robots = files.get("robots.txt") ?? "";
    expect(robots).toContain(`Sitemap: ${PRODUCTION_ORIGIN}/sitemap.xml`);

    const headers = files.get("_headers") ?? "";
    expect(headers).toContain(
      "Cache-Control: public, no-cache, must-revalidate",
    );
    expect(headers).toContain("! Cache-Control");
    expect(headers).toContain("Content-Type: application/json; charset=utf-8");
    expect(headers).toContain("Content-Type: image/svg+xml");
    expect(headers).not.toContain(STAGING_ROBOTS_HEADER);

    // Every embedded time-series chart ID matches an SVG in index.html.
    const tsPayloadMatch = html.match(
      /<script type="application\/json" id="ts-charts-data">([\s\S]*?)<\/script>/,
    );
    expect(tsPayloadMatch?.[1]).toBeDefined();
    const tsPayload = JSON.parse(tsPayloadMatch?.[1] ?? "{}");
    expect(Object.keys(tsPayload).length).toBeGreaterThan(0);
    for (const chartId of Object.keys(tsPayload)) {
      expect(html).toContain(`id="${chartId}"`);
    }

    // Executive Pulse, interactive analytical controls, Compare A -> B, milestones, /data/*.json & /badges/*.svg
    expect(html).toContain('id="pulse-overview"');
    expect(html).toContain('data-pulse-domain="epochs"');
    expect(html).toContain('data-pulse-domain="core"');
    expect(html).toContain('data-pulse-domain="codebase"');
    expect(html).toContain('data-pulse-domain="health"');
    expect(html).toContain('data-pulse-domain="api"');
    expect(html).toContain('id="ts-controls"');
    expect(html).toContain('id="ts-charts-data"');
    expect(html).toContain('id="cp-compare-controls"');
    expect(html).toContain('id="cp-compare-data"');
    expect(html).toContain('id="cp-compare-output"');
    expect(html).toContain('class="ms-markers"');
    expect(html).toContain('data-ms-date="2026-12-14"');
    expect(html).not.toContain("fetch(");

    expect(files.has("data/index.json")).toBe(true);
    expect(files.has("data/epochs.json")).toBe(true);
    expect(files.has("data/codebase.json")).toBe(true);
    expect(files.has("data/code-health.json")).toBe(true);
    expect(files.has("data/api-surface.json")).toBe(true);
    expect(files.has("data/rust-core.json")).toBe(true);
    expect(files.has("data/milestones.json")).toBe(true);
    for (const badge of [
      "badges/endpoints.svg",
      "badges/tla-models.svg",
      "badges/lean-theorems.svg",
      "badges/engine-wasm.svg",
      "badges/ci-p50.svg",
      "badges/review-runs.svg",
    ]) {
      expect(files.has(badge)).toBe(true);
    }
  });

  test("renders staging with noindex meta, X-Robots-Tag header, and no canonical or sitemap", async () => {
    const { epochs, codebase, apiSurface, rustCore } = await loadSiteInputs();
    const files = renderSite({
      epochs,
      codebase,
      apiSurface,
      rustCore,
      environment: "staging",
    });

    const html = files.get("index.html") ?? "";
    expect(html).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(html).not.toContain('rel="canonical"');
    expect(html).not.toContain('property="og:url"');

    expect(files.has("sitemap.xml")).toBe(false);
    expect(files.get("robots.txt")).toBe("User-agent: *\nAllow: /\n");
    expect(files.get("_headers")).toContain(STAGING_ROBOTS_HEADER);
    expect(files.get("404.html")).toContain(
      'name="robots" content="noindex, nofollow"',
    );
  });

  test("renders the Formal Verification tab from the committed history", async () => {
    const [{ epochs, codebase, apiSurface, rustCore }, formal] =
      await Promise.all([
        loadSiteInputs(),
        loadFormalVerificationHistory(formalPath),
      ]);
    const input = { epochs, codebase, apiSurface, rustCore };
    const html =
      renderSite({ ...input, formal, environment: "production" }).get(
        "index.html",
      ) ?? "";
    const latest = formal.days.at(-1);
    expect(html).toContain('id="tab-formal"');
    expect(html).toContain(
      `<label for="tab-formal" class="primary-tab">Formal Verification (${latest?.tla.registeredModels} models)</label>`,
    );
    expect(html).toContain('<div class="section-formal">');
    expect(html).toContain('id="formal-inventory"');
    expect(html).toContain("TLA+ models ·");
    expect(html).toContain("packages/metrics/data/formalVerification.json");
    const without =
      renderSite({ ...input, environment: "production" }).get("index.html") ??
      "";
    expect(without).not.toContain('id="tab-formal"');
  });

  test("validates PUBLIC_ENVIRONMENT values and client script syntax", () => {
    expect(parseDeployEnvironment(undefined)).toBeUndefined();
    expect(parseDeployEnvironment("")).toBeUndefined();
    expect(parseDeployEnvironment("staging")).toBe("staging");
    expect(parseDeployEnvironment("production")).toBe("production");
    expect(() => parseDeployEnvironment("preview")).toThrow();
    expect(() => new Function(buildClientScript())).not.toThrow();
  });

  test("selecting all modules in the client payload matches every day's total code", async () => {
    const codebase = await loadCodebaseLinesHistory(codebaseLinesPath);
    const payload = buildCodebaseClientPayload(codebase);
    const summed = sumSelectedSeries(payload.days, payload.modules);
    expect(summed.sourceCode.length).toBe(codebase.days.length);
    for (let index = 0; index < codebase.days.length; index++) {
      const day = codebase.days[index];
      expect(day).toBeDefined();
      if (!day) continue;
      expect(summed.sourceCode[index]).toBe(day.source.code);
      expect(summed.testCode[index]).toBe(day.test.code);
    }
  });

  test("builds the largest days chart the script draws with every module chosen", async () => {
    const codebase = await loadCodebaseLinesHistory(codebaseLinesPath);
    const payload = buildCodebaseClientPayload(codebase);
    const summed = sumSelectedSeries(payload.days, payload.modules);
    const drawn = largestDaysChart(
      payload.days.map((day) => day.date),
      summed.sourceCode,
      summed.testCode,
      50,
      120,
    );
    const html = renderCodebaseView(codebase);
    expect(html).toContain(
      '<table class="lb-chart" id="cb-largest-chart" role="grid" aria-readonly="true"',
    );
    expect(html).toContain('data-columns="50" data-height="120"');
    expect(html).toContain(`<tbody>${drawn.row}</tbody>`);
    expect(html).toContain(`<h3 id="cb-largest-heading">${drawn.heading}</h3>`);
    expect(drawn.heading).toBe("The 50 largest days by code added");
    expect(html.indexOf('id="cb-module-bars"')).toBeLessThan(
      html.indexOf('id="cb-largest-chart"'),
    );

    const script = buildClientScript();
    expect(script).toContain("function largestDaysChart(");
    expect(script).toContain('getElementById("cb-largest-chart")');
  });

  test("keys each two-series chart with swatches drawn like its lines", () => {
    const day = {
      date: "2026-12-01",
      revision: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      source: { files: 10, blank: 5, comment: 2, code: 1000 },
      test: { files: 5, blank: 2, comment: 1, code: 500 },
      modules: { "packages/api": [10, 1000, 5, 500] as const },
      languages: { TypeScript: [10, 1000, 5, 500] as const },
      generated: { files: 3, blank: 0, comment: 0, code: 28_500 },
    };
    const html = renderCodebaseView({
      schemaVersion: CODEBASE_LINES_SCHEMA_VERSION,
      generatedAt: "2026-12-01T00:00:00.000Z",
      days: [day],
      cleanupPasses: [],
    });
    const keys = html.match(/<ul class="cb-key">.*?<\/ul>/g) ?? [];
    expect(keys).toHaveLength(3);
    const [linesKey, filesKey, languagesKey] = keys;
    expect(languagesKey).toContain('fill="#3178c6"');
    expect(languagesKey).toContain("TypeScript 100.0%");
    expect(linesKey).toMatch(
      /stroke="var\(--accent\)"[^>]*\/><\/svg>Source code</,
    );
    expect(linesKey).toMatch(
      /stroke="var\(--chart-test\)"[^>]*stroke-dasharray="4 3"[^>]*\/><\/svg>Test code</,
    );
    expect(filesKey).toContain("Source files");
    expect(filesKey).toContain("Test files");
    expect(html).toMatch(
      /class="cb-line-secondary" d="[^"]*" fill="none" stroke="var\(--chart-test\)" stroke-width="2" stroke-dasharray="4 3"/,
    );
    expect(html).not.toContain("Solid green");
    expect(html).not.toContain("generated/data JSON");
  });

  test("renders the engine-worker panels and optional nightly-probes watch cleanly", async () => {
    const [
      { epochs, codebase, apiSurface, rustCore },
      engineWorker,
      nightlyProbes,
    ] = await Promise.all([
      loadSiteInputs(),
      loadEngineWorkerLedger(
        resolve(resultsDir, "engine-worker", "benchmarks.json"),
      ),
      loadNightlyProbes(resolve(srcDir, "fixtures/nightlyProbes.json")),
    ]);
    const input = { epochs, codebase, apiSurface, rustCore };
    const rendered = renderSite({
      ...input,
      engineWorker,
      nightlyProbes,
      environment: "production",
    });
    const html = rendered.get("index.html") ?? "";
    const epochsStart = html.indexOf('class="section-epochs"');
    const coreStart = html.indexOf('class="section-core"');
    const coreEnd = html.indexOf('id="core-history"');
    const nightlyAt = html.indexOf('id="nightly-probes"');
    expect(coreStart).toBeGreaterThan(-1);
    expect(nightlyAt).toBeGreaterThan(epochsStart);
    expect(nightlyAt).toBeLessThan(coreStart);
    expect(html).toContain('id="nightly-probes-alerts"');
    expect(html).toContain("Automated Nightly Watch · Fixed Hardware");
    expect(rendered.has("data/nightly-probes.json")).toBe(true);
    expect(html.indexOf('id="core-engine-worker"')).toBeGreaterThan(coreEnd);
    expect(html).toContain('id="core-engine-stack"');
    expect(html).toContain('id="core-wasm-crates"');
    expect(html.slice(coreStart, coreEnd)).toContain(
      '<div class="kpi-label">tearleads_engine_wasm.wasm</div>',
    );

    const withoutFiles = renderSite({ ...input, environment: "production" });
    const without = withoutFiles.get("index.html") ?? "";
    expect(without).not.toContain('id="core-engine-worker"');
    expect(without).not.toContain('id="nightly-probes"');
    expect(withoutFiles.has("data/nightly-probes.json")).toBe(false);
  });
});
