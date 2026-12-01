import { describe, expect, test } from "bun:test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildClientScript } from "./clientScript";
import { loadCodebaseLinesHistory } from "./codebaseLines";
import { buildCodebaseClientPayload } from "./codebaseView";
import { loadEpochLedger } from "./epochs";
import { buildEpochClientPayload, renderEpochsView } from "./epochsView";
import { sumSelectedSeries } from "./pageLogic";
import { renderSite } from "./site";
import {
  PRODUCTION_ORIGIN,
  parseDeployEnvironment,
  STAGING_ROBOTS_HEADER,
} from "./web";

const srcDir = dirname(fileURLToPath(import.meta.url));
const resultsDir = resolve(srcDir, "..", "..", "performance", "results");
const codebaseLinesPath = resolve(srcDir, "..", "data", "codebaseLines.json");

describe("renderSite", () => {
  test("renders production metadata, sitemap, and cache headers without noindex", async () => {
    const [epochs, codebase] = await Promise.all([
      loadEpochLedger(resultsDir),
      loadCodebaseLinesHistory(codebaseLinesPath),
    ]);
    const files = renderSite({ epochs, codebase, environment: "production" });

    const html = files.get("index.html") ?? "";
    expect(html).toContain(
      `<link rel="canonical" href="${PRODUCTION_ORIGIN}/">`,
    );
    expect(html).toContain(`content="${PRODUCTION_ORIGIN}/og-image.png"`);
    expect(html).not.toContain('name="robots" content="noindex');
    expect(html).toContain("Performance Epochs");
    expect(html).toContain("Codebase Lines");
    expect(html).toContain('id="epochs-data"');
    expect(html).toContain('id="codebase-data"');
    expect(html).toContain('id="cb-cleanup-passes"');
    expect(html).toContain("https://github.com/a2f0/tearleads/pull/2080");

    const sitemap = files.get("sitemap.xml") ?? "";
    expect(sitemap).toContain(`<loc>${PRODUCTION_ORIGIN}/</loc>`);

    const robots = files.get("robots.txt") ?? "";
    expect(robots).toContain(`Sitemap: ${PRODUCTION_ORIGIN}/sitemap.xml`);

    const headers = files.get("_headers") ?? "";
    expect(headers).toContain(
      "Cache-Control: public, no-cache, must-revalidate",
    );
    expect(headers).not.toContain(STAGING_ROBOTS_HEADER);
  });

  test("renders staging with noindex meta, X-Robots-Tag header, and no canonical or sitemap", async () => {
    const [epochs, codebase] = await Promise.all([
      loadEpochLedger(resultsDir),
      loadCodebaseLinesHistory(codebaseLinesPath),
    ]);
    const files = renderSite({ epochs, codebase, environment: "staging" });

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

  test("validates PUBLIC_ENVIRONMENT values and client script syntax", () => {
    expect(parseDeployEnvironment(undefined)).toBeUndefined();
    expect(parseDeployEnvironment("")).toBeUndefined();
    expect(parseDeployEnvironment("staging")).toBe("staging");
    expect(parseDeployEnvironment("production")).toBe("production");
    expect(() => parseDeployEnvironment("preview")).toThrow();
    expect(() => new Function(buildClientScript())).not.toThrow();
  });

  test("renders checkpoint agent and effort attribution when present and omits it when absent", () => {
    const baseCheckpoint = {
      key: "e5/000-baseline",
      epoch: 5,
      id: "000-baseline",
      seq: 0,
      shortName: "E5·000",
      label: "Baseline",
      kind: "baseline" as const,
      recordedAt: "2026-12-01T00:00:00.000Z",
      revision: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      issues: [],
      values: {},
      rawSnapshot: {},
      topApiRoutes: [],
      topClientQueries: [],
    };
    const attributed = {
      ...baseCheckpoint,
      key: "e5/001-step",
      id: "001-step",
      seq: 1,
      shortName: "E5·001",
      label: "Attributed step",
      kind: "checkpoint" as const,
      agent: "Gemini 4 Neon",
      effort: "high",
    };
    const ledger = {
      epochs: [
        {
          epoch: 5,
          title: "Epoch 5",
          startedAt: "2026-12-01T00:00:00.000Z",
          status: "active" as const,
          checkpoints: [baseCheckpoint, attributed],
        },
      ],
      checkpoints: [baseCheckpoint, attributed],
      latestRecordedAt: attributed.recordedAt,
    };

    const { html } = renderEpochsView(ledger);
    expect(html).toContain(
      '<span class="badge badge-neutral">Gemini 4 Neon (high)</span>',
    );
    const payload = buildEpochClientPayload(ledger) as Record<
      string,
      { agent: string | null; effort: string | null; agentLabel: string | null }
    >;
    expect(payload["e5/000-baseline"]).toMatchObject({
      agent: null,
      effort: null,
      agentLabel: null,
    });
    expect(payload["e5/001-step"]).toMatchObject({
      agent: "Gemini 4 Neon",
      effort: "high",
      agentLabel: "Gemini 4 Neon (high)",
    });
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
});
