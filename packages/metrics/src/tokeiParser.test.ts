import { describe, expect, test } from "bun:test";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadCodebaseLinesHistory } from "./codebaseLines";
import {
  isTestFilePath,
  moduleNameForFile,
  summarizeTokeiOutput,
} from "./tokeiParser";

const srcDir = dirname(fileURLToPath(import.meta.url));
const dataPath = resolve(srcDir, "..", "data", "codebaseLines.json");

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

  test("summarizes tokei JSON into source/test, modules, and languages", () => {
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
    expect(summary.test).toEqual({
      files: 1,
      blank: 3,
      comment: 2,
      code: 60,
    });
    expect(summary.modules["packages/api"]?.source.code).toBe(100);
    expect(summary.modules["packages/api"]?.test.code).toBe(60);
    const { docs } = summary.modules;
    const { TypeScript } = summary.languages;
    expect(docs?.source.code).toBe(40);
    expect(TypeScript?.source.code).toBe(100);
    expect(TypeScript?.test.code).toBe(60);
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
