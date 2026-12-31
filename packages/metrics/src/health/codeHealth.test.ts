import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatCodeHealthHistory,
  loadCodeHealthHistory,
  parseCodeHealthHistory,
} from "./codeHealth";
import { codeHealthDay, codeHealthHistory } from "./codeHealth.testFixtures";
import {
  classifyTestFiles,
  countOpenApiResponseFields,
  nearestRank,
  selectPostgresSchemaSource,
  sumGrepCounts,
  summarizeDuplicationBaseline,
  summarizeOpenApi,
  summarizePostgresSnapshot,
  summarizeSourceShapeBaseline,
  summarizeSqliteReference,
  summarizeTestTimings,
} from "./codeHealthStatic";

const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(srcDir, "..", "..", "..");
const dataPath = resolve(srcDir, "..", "data", "codeHealth.json");

describe("code health history", () => {
  test("loads the committed history through the closed schema", async () => {
    const history = await loadCodeHealthHistory(dataPath);
    expect(history.days.length).toBeGreaterThan(200);
    expect(history.days[0]?.date).toBe("2026-03-21");
    expect(history.analysis.length).toBeGreaterThan(30);
    expect(history.footprint.length).toBeGreaterThan(5);
    for (const sample of history.analysis) {
      if (!sample.deslop) continue;
      expect(sample.deslop.oversizedFiles).toBeLessThanOrEqual(
        sample.deslop.scannedFiles,
      );
      expect(sample.deslop.microFiles).toBeLessThanOrEqual(
        sample.deslop.scannedFiles,
      );
      expect(sample.deslop.suppressionClusters).toBeLessThanOrEqual(
        sample.deslop.scannedFiles,
      );
    }
    const text = await readFile(dataPath, "utf8");
    expect(formatCodeHealthHistory(history)).toBe(text);
  });

  test("round-trips through the one-line-per-entry format", () => {
    const history = codeHealthHistory();
    const text = formatCodeHealthHistory(history);
    expect(text).toContain('  "analysis": [],');
    expect(parseCodeHealthHistory(text)).toEqual(history);
  });

  test("rejects unknown, missing, and malformed fields", () => {
    const valid = JSON.parse(formatCodeHealthHistory(codeHealthHistory()));
    const mutate = (edit: (value: typeof valid) => void) => {
      const copy = structuredClone(valid);
      edit(copy);
      return () => parseCodeHealthHistory(JSON.stringify(copy));
    };
    expect(
      mutate((v) => {
        v.days[0].branch = "main";
      }),
    ).toThrow("Unexpected key root.days[0].branch");
    expect(
      mutate((v) => {
        delete v.days[0].tests.rustTests;
      }),
    ).toThrow("Missing key root.days[0].tests.rustTests");
    expect(
      mutate((v) => {
        v.days[0].revision = "abc";
      }),
    ).toThrow("40-character commit");
    expect(
      mutate((v) => {
        v.days[0].tests.bunTestCases = -1;
      }),
    ).toThrow("non-negative integer");
    expect(
      mutate((v) => {
        v.days[1].date = "2026-12-19";
      }),
    ).toThrow("ascending");
    expect(
      mutate((v) => {
        v.sampling.footprint = "daily";
      }),
    ).toThrow("weekly");
    expect(
      mutate((v) => {
        v.schemaVersion = 2;
      }),
    ).toThrow("schemaVersion");
  });

  test("rejects free text where a package or directory label belongs", () => {
    const history = codeHealthHistory({
      days: [
        codeHealthDay("2026-12-21", {
          duplication: {
            threshold: 100,
            directories: 1,
            totalLines: 5,
            top: [{ directory: "secret value with spaces", lines: 5 }],
          },
        }),
      ],
    });
    expect(() =>
      parseCodeHealthHistory(formatCodeHealthHistory(history)),
    ).toThrow("path-like label");
  });
});

describe("daily readers", () => {
  test("summarizes the duplication ratchet, largest directories first", () => {
    const reading = summarizeDuplicationBaseline(
      JSON.stringify({
        schemaVersion: 1,
        threshold: 100,
        directories: { a: 10, b: 300, c: 120, d: 5, e: 7, f: 9 },
      }),
    );
    expect(reading).toEqual({
      threshold: 100,
      directories: 6,
      totalLines: 451,
      top: [
        { directory: "b", lines: 300 },
        { directory: "c", lines: 120 },
        { directory: "a", lines: 10 },
        { directory: "f", lines: 9 },
        { directory: "e", lines: 7 },
      ],
    });
    expect(summarizeDuplicationBaseline("not json")).toBeNull();
  });

  test("summarizes source-shape allowances and suppressions", () => {
    const reading = summarizeSourceShapeBaseline(
      JSON.stringify({
        approvedStarExports: { "a.ts": ["./x", "./y"], "b.ts": ["./z"] },
        fileSizes: { "big.ts": { lines: 600, bytes: 1 } },
        suppressions: { "c.tsx": { biomeIgnore: 2, tsExpectError: 1 } },
      }),
    );
    expect(reading).toEqual({
      overLimitFiles: 1,
      suppressionFiles: 1,
      suppressions: 3,
      approvedBarrels: 2,
      approvedStarExports: 3,
    });
  });

  test("picks the Postgres Drizzle folder with the most migrations", () => {
    const source = selectPostgresSchemaSource([
      "packages/api-shared/drizzle/0000_base.sql",
      "packages/api-shared/drizzle/0001_next.sql",
      "packages/api-shared/drizzle/meta/0000_snapshot.json",
      "packages/api-shared/drizzle/meta/0001_snapshot.json",
      "packages/api-shared/drizzle-sqlite/0000_base.sql",
      "packages/api-shared/drizzle-sqlite/meta/0007_snapshot.json",
      "packages/api/drizzle/0000_old.sql",
      "packages/api/drizzle/meta/0000_snapshot.json",
    ]);
    expect(source).toEqual({
      snapshotPath: "packages/api-shared/drizzle/meta/0001_snapshot.json",
      migrations: 2,
    });
    expect(selectPostgresSchemaSource(["README.md"])).toBeNull();
  });

  test("counts Postgres tables and indexes, and SQLite reference tables", () => {
    expect(
      summarizePostgresSnapshot(
        JSON.stringify({
          dialect: "postgresql",
          tables: {
            "public.a": { indexes: { a_idx: {}, a_b_idx: {} } },
            "public.b": { indexes: {} },
          },
        }),
      ),
    ).toEqual({ tables: 2, indexes: 2 });
    expect(
      summarizePostgresSnapshot(
        JSON.stringify({ dialect: "sqlite", tables: {} }),
      ),
    ).toBeNull();
    expect(
      summarizeSqliteReference(
        JSON.stringify({
          migrations: ["baseline", "add_column"],
          tables: [{ kind: "table" }, { kind: "view" }, { kind: "table" }],
        }),
      ),
    ).toEqual({ tables: 2, migrations: 2 });
  });

  test("expands OpenAPI response references so inline and named schemas count alike", () => {
    const inline = {
      paths: {
        "/a": {
          get: {
            responses: {
              200: {
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        id: { type: "string" },
                        items: {
                          type: "array",
                          items: { properties: { name: {}, size: {} } },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          parameters: [],
        },
      },
    };
    const named = {
      components: {
        schemas: {
          Item: { properties: { name: {}, size: {} } },
          Node: {
            properties: { child: { $ref: "#/components/schemas/Node" } },
          },
        },
      },
      paths: {
        "/a": {
          get: {
            responses: {
              200: {
                content: {
                  "application/json": {
                    schema: {
                      properties: {
                        id: {},
                        items: { items: { $ref: "#/components/schemas/Item" } },
                      },
                    },
                  },
                },
              },
            },
          },
          post: {
            responses: {
              200: {
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/Node" },
                  },
                },
              },
            },
          },
        },
      },
    };
    expect(countOpenApiResponseFields(inline)).toBe(4);
    // `Node` recurses: its `child` counts once, then the cycle stops.
    expect(countOpenApiResponseFields(named)).toBe(5);
    expect(summarizeOpenApi(JSON.stringify(named))).toEqual({
      operations: 2,
      schemas: 2,
      responseFields: 5,
    });
  });

  test("combines committed test timings with a nearest-rank p95", () => {
    const files = Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => [
        `f${index}.test.ts`,
        index + 1,
      ]),
    );
    const reading = summarizeTestTimings([
      JSON.stringify({ version: 1, files }),
      JSON.stringify({ version: 1, files: { "slow.test.ts": 1000.4 } }),
      "{ broken",
    ]);
    expect(reading).toEqual({
      files: 21,
      totalMs: 1210,
      p95FileMs: 20,
      slowestFileMs: 1000,
    });
    expect(summarizeTestTimings([])).toBeNull();
    expect(nearestRank([1, 2, 3, 4], 50)).toBe(2);
  });

  test("sums git grep counts and classifies test files", () => {
    expect(sumGrepCounts("abc:a.test.ts:3\nabc:b/c.test.ts:4\n")).toBe(7);
    expect(sumGrepCounts("")).toBe(0);
    expect(
      classifyTestFiles([
        "packages/a/src/x.test.ts",
        "packages/a/src/y.test.tsx",
        "packages/app-web/e2e/z.spec.ts",
        "packages/a/test-timings.json",
        "packages/a/src/x.ts",
      ]),
    ).toEqual({
      bunTestFiles: ["packages/a/src/x.test.ts", "packages/a/src/y.test.tsx"],
      playwrightSpecs: ["packages/app-web/e2e/z.spec.ts"],
      testTimings: ["packages/a/test-timings.json"],
    });
  });

  test("reads today's committed baselines and artifacts", async () => {
    const read = (path: string) => readFile(resolve(repoRoot, path), "utf8");
    const [duplication, sourceShape, sqlite, openApi] = await Promise.all([
      read("scripts/checks/duplicationBaseline.json"),
      read("scripts/checks/sourceShapeBaseline.json"),
      read("generated/database/sqlite.json"),
      read("generated/openapi.json"),
    ]);
    expect(
      summarizeDuplicationBaseline(duplication)?.totalLines,
    ).toBeGreaterThan(0);
    expect(
      summarizeSourceShapeBaseline(sourceShape)?.approvedBarrels,
    ).toBeGreaterThan(0);
    expect(summarizeSqliteReference(sqlite)?.tables).toBeGreaterThan(0);
    expect(summarizeOpenApi(openApi)?.responseFields).toBeGreaterThan(0);
  });
});
