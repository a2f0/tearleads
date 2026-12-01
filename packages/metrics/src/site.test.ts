import { describe, expect, test } from "bun:test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildClientScript } from "./clientScript";
import { loadCodebaseLinesHistory } from "./codebaseLines";
import { buildCodebaseClientPayload } from "./codebaseView";
import { loadEpochLedger } from "./epochs";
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
