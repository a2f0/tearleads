import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CODEBASE_LINES_SCHEMA_VERSION,
  type CodebaseLinesHistory,
  loadCodebaseLinesHistory,
} from "./codebaseLines";
import { renderCodebaseView } from "./codebaseView";
import {
  isExcludedMetricsPath,
  isGeneratedDataPath,
  isTestFilePath,
  moduleNameForFile,
  summarizeTokeiOutput,
} from "./tokeiParser";

const srcDir = dirname(fileURLToPath(import.meta.url));
const dataPath = resolve(srcDir, "..", "data", "codebaseLines.json");
const countLinesScriptPath = resolve(
  srcDir,
  "..",
  "..",
  "..",
  "scripts",
  "checks",
  "countLines.ts",
);
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("tokeiParser", () => {
  test("classifies test files identically to countLines.ts", () => {
    expect(isTestFilePath("packages/api/src/routes/auth.test.ts")).toBe(true);
    expect(isTestFilePath("packages/app-web/e2e/login.spec.ts")).toBe(true);
    expect(isTestFilePath("packages/api/tests/helper.ts")).toBe(true);
    expect(isTestFilePath("packages/api/src/__tests__/foo.ts")).toBe(true);
    expect(isTestFilePath("packages/api/src/routes/auth.ts")).toBe(false);
    expect(isTestFilePath("packages/app/src/testingLabel.ts")).toBe(false);
  });

  test("maps file paths to workspace modules identically to countLines.ts", () => {
    expect(
      moduleNameForFile("/repo/packages/client-sdk/src/index.ts", "/repo"),
    ).toBe("packages/client-sdk");
    expect(
      moduleNameForFile("./docs/developer/infrastructure.md", "/repo"),
    ).toBe("docs");
    expect(moduleNameForFile("./package.json", "/repo")).toBe("(root)");
  });

  test("excludes Drizzle schema snapshot JSON and tracks generated data artifacts", () => {
    expect(
      isExcludedMetricsPath(
        "/repo/packages/api-shared/drizzle/meta/0020_snapshot.json",
      ),
    ).toBe(true);
    expect(
      isExcludedMetricsPath(
        "packages/api-shared/drizzle-sqlite/meta/0000_snapshot.json",
      ),
    ).toBe(true);
    expect(
      isExcludedMetricsPath("packages/api-shared/drizzle/meta/_journal.json"),
    ).toBe(false);
    expect(
      isExcludedMetricsPath(
        "packages/api-shared/drizzle/0000_greenfield_baseline.sql",
      ),
    ).toBe(false);

    expect(isGeneratedDataPath("/repo/docs/openapi.json", "/repo")).toBe(true);
    expect(
      isGeneratedDataPath(
        "/repo/packages/metrics/data/codebaseLines.json",
        "/repo",
      ),
    ).toBe(true);
    expect(
      isGeneratedDataPath(
        "/repo/packages/performance/results/epoch-4/snapshots/000-baseline.json",
        "/repo",
      ),
    ).toBe(true);
    expect(
      isGeneratedDataPath(
        "/repo/packages/client-sdk/test-timings.json",
        "/repo",
      ),
    ).toBe(true);
    expect(isGeneratedDataPath("/repo/package.json", "/repo")).toBe(false);
  });

  test("summarizes tokei JSON into source/test/generated, modules, and languages while skipping Drizzle snapshots", () => {
    const sample = JSON.stringify({
      TypeScript: {
        reports: [
          {
            name: "/repo/packages/api/src/index.ts",
            stats: { blanks: 5, comments: 10, code: 100 },
          },
          {
            name: "/repo/packages/api/src/index.test.ts",
            stats: { blanks: 3, comments: 2, code: 60 },
          },
        ],
      },
      JSON: {
        reports: [
          {
            name: "/repo/packages/api-shared/drizzle/meta/0020_snapshot.json",
            stats: { blanks: 0, comments: 0, code: 7400 },
          },
          {
            name: "/repo/docs/openapi.json",
            stats: { blanks: 0, comments: 0, code: 500 },
          },
        ],
      },
      Markdown: {
        reports: [
          {
            name: "/repo/docs/guide.md",
            stats: { blanks: 2, comments: 0, code: 40 },
          },
        ],
      },
      Total: { reports: [] },
    });

    const summary = summarizeTokeiOutput(sample, "/repo");
    expect(summary.source).toEqual({
      files: 2,
      blank: 7,
      comment: 10,
      code: 140,
    });
    expect(summary.generated).toEqual({
      files: 1,
      blank: 0,
      comment: 0,
      code: 500,
    });
    expect(summary.test).toEqual({
      files: 1,
      blank: 3,
      comment: 2,
      code: 60,
    });
    expect(summary.modules["packages/api-shared"]).toBeUndefined();
    expect(summary.modules["packages/api"]?.source.code).toBe(100);
    expect(summary.modules["packages/api"]?.test.code).toBe(60);
    const { docs } = summary.modules;
    const { TypeScript, JSON: jsonLang } = summary.languages;
    expect(docs?.source.code).toBe(40);
    expect(jsonLang).toBeUndefined();
    expect(TypeScript?.source.code).toBe(100);
    expect(TypeScript?.test.code).toBe(60);
  });

  test("keeps Drizzle snapshot exclusion pattern in sync with scripts/checks/countLines.ts", async () => {
    const [countLinesSource, parserSource] = await Promise.all([
      readFile(countLinesScriptPath, "utf8"),
      readFile(join(srcDir, "tokeiParser.ts"), "utf8"),
    ]);
    const extract = (source: string) =>
      /const DRIZZLE_SNAPSHOT_PATTERN =\s*([^\n;]+);/u.exec(source)?.[1];
    expect(extract(countLinesSource)).toBeDefined();
    expect(extract(countLinesSource)).toBe(extract(parserSource));
  });

  test("renders generated/data exclusion callout when present and omits it when absent", () => {
    const baseDay = {
      date: "2026-12-01",
      revision: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      source: { files: 10, blank: 5, comment: 2, code: 1000 },
      test: { files: 5, blank: 2, comment: 1, code: 500 },
      modules: { "packages/api": [10, 1000, 5, 500] as const },
      languages: { TypeScript: [10, 1000, 5, 500] as const },
    };
    const baseHistory: CodebaseLinesHistory = {
      schemaVersion: CODEBASE_LINES_SCHEMA_VERSION,
      generatedAt: "2026-12-01T00:00:00.000Z",
      days: [baseDay],
      cleanupPasses: [],
    };
    const withoutGenerated = renderCodebaseView(baseHistory);
    expect(withoutGenerated).toContain("Drizzle snapshots excluded.");
    expect(withoutGenerated).not.toContain("generated/data JSON");

    const withGenerated = renderCodebaseView({
      ...baseHistory,
      days: [
        {
          ...baseDay,
          generated: { files: 3, blank: 0, comment: 0, code: 28_500 },
        },
      ],
    });
    expect(withGenerated).toContain(
      "Drizzle snapshots excluded; 28,500 lines (3 files) of generated/data JSON tracked outside source.",
    );
  });

  test("rejects malformed generated stats in codebaseLines.json", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tearleads-metrics-gen-"));
    tempDirs.push(dir);
    const badPath = join(dir, "bad.json");
    await writeFile(
      badPath,
      JSON.stringify({
        schemaVersion: CODEBASE_LINES_SCHEMA_VERSION,
        generatedAt: "2026-12-01T00:00:00.000Z",
        days: [
          {
            date: "2026-12-01",
            revision: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            source: { files: 1, blank: 0, comment: 0, code: 10 },
            test: { files: 0, blank: 0, comment: 0, code: 0 },
            generated: { files: 1, blank: 0, comment: 0, code: -5 },
            modules: {},
            languages: {},
          },
        ],
        cleanupPasses: [],
      }),
      "utf8",
    );
    await expect(loadCodebaseLinesHistory(badPath)).rejects.toThrow(
      "Expected non-negative integer at days[0].generated.code",
    );
  });
});

describe("committed codebaseLines.json", () => {
  test("parses cleanly with monotonically ordered daily snapshots", async () => {
    const history = await loadCodebaseLinesHistory(dataPath);
    expect(history.days.length).toBeGreaterThan(100);
    for (let index = 1; index < history.days.length; index++) {
      const prev = history.days[index - 1];
      const curr = history.days[index];
      expect(prev && curr && prev.date < curr.date).toBe(true);
    }
    const latest = history.days.at(-1);
    expect(latest?.source.code).toBeGreaterThan(100_000);
    expect(latest?.test.code).toBeGreaterThan(100_000);
    expect(join(srcDir, "..", "data", "codebaseLines.json")).toBe(dataPath);
  });

  test("records cleanup passes oldest-first, each measured across its own merge", async () => {
    const { cleanupPasses } = await loadCodebaseLinesHistory(dataPath);
    expect(cleanupPasses.find((pass) => pass.pr === 2080)?.kind).toBe("deslop");
    expect(cleanupPasses.find((pass) => pass.pr === 2309)?.kind).toBe(
      "greenfield",
    );
    for (let index = 0; index < cleanupPasses.length; index++) {
      const pass = cleanupPasses[index];
      const prev = cleanupPasses[index - 1];
      expect(pass?.revision).not.toBe(pass?.parent);
      expect(pass?.subject.endsWith(`(#${pass?.pr})`)).toBe(true);
      if (prev && pass) expect(prev.date <= pass.date).toBe(true);
    }
  });
});
