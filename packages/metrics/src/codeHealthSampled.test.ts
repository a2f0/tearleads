import { describe, expect, test } from "bun:test";
import { codeHealthDay, codeHealthHistory } from "./codeHealth.testFixtures";
import {
  isoWeekStart,
  parseCollectCodeHealthArgs,
  planCodeHealthDays,
  planSamples,
  readToolPins,
  selectSampleTargets,
  sumByteSizes,
  summarizeDependencyReport,
  summarizeDeslopReport,
  summarizeStateMachineReport,
} from "./codeHealthSampled";
import { codeHealthSummary, renderCodeHealthView } from "./codeHealthView";

const rev = (char: string) => char.repeat(40);
const target = (date: string, char: string) => ({ date, revision: rev(char) });

describe("sample selection", () => {
  test("starts ISO weeks on Monday", () => {
    expect(isoWeekStart("2026-12-21")).toBe("2026-12-21");
    expect(isoWeekStart("2026-12-27")).toBe("2026-12-21");
    expect(isoWeekStart("2027-01-01")).toBe("2026-12-28");
  });

  test("samples the last commit day of each week or month", () => {
    const targets = [
      target("2026-11-30", "1"),
      target("2026-12-02", "2"),
      target("2026-12-06", "3"),
      target("2026-12-07", "4"),
      target("2026-12-21", "5"),
    ];
    expect(selectSampleTargets(targets, "weekly").map((t) => t.date)).toEqual([
      "2026-12-06",
      "2026-12-07",
      "2026-12-21",
    ]);
    expect(selectSampleTargets(targets, "monthly").map((t) => t.date)).toEqual([
      "2026-11-30",
      "2026-12-21",
    ]);
  });

  test("keeps days whose commit is unchanged and remeasures the rest", () => {
    const recorded = [
      { ...codeHealthDay("2026-12-01"), revision: rev("1") },
      { ...codeHealthDay("2026-12-02"), revision: rev("2") },
    ];
    const plan = planCodeHealthDays(
      [
        target("2026-12-01", "1"),
        target("2026-12-02", "9"),
        target("2026-12-03", "3"),
      ],
      recorded,
    );
    expect(plan.keep.map((day) => day.date)).toEqual(["2026-12-01"]);
    expect(plan.pending.map((t) => t.date)).toEqual([
      "2026-12-02",
      "2026-12-03",
    ]);
  });

  test("reuses samples by commit", () => {
    const { cached, pending } = planSamples(
      [target("2026-12-06", "a"), target("2026-12-13", "b")],
      [{ revision: rev("a") }, { revision: rev("c") }],
    );
    expect([...cached.keys()]).toEqual([rev("a"), rev("c")]);
    expect(pending.map((t) => t.date)).toEqual(["2026-12-13"]);
  });
});

describe("sampled report summaries", () => {
  test("counts deslop leads by signal kind", () => {
    const report = {
      repos: [
        {
          scanned: 50,
          more: 1,
          files: [
            {
              signals: [
                { kind: "long-function", count: 3 },
                { kind: "suppressions" },
              ],
            },
            { signals: [{ kind: "oversized-file" }, { kind: "micro-file" }] },
          ],
          duplicates: [{}, {}],
          parametricDuplicates: [{}],
          directories: [
            { duplicateLines: 10, parametricLines: 4 },
            { duplicateLines: 5, parametricLines: 0 },
          ],
        },
      ],
    };
    expect(summarizeDeslopReport(report)).toEqual({
      scannedFiles: 50,
      leadFiles: 3,
      duplicateBlocks: 2,
      parametricClones: 1,
      duplicateLines: 15,
      parametricLines: 4,
      longFunctions: 3,
      oversizedFiles: 1,
      suppressionClusters: 1,
      microFiles: 1,
    });
    expect(() => summarizeDeslopReport({ repos: [] })).toThrow("no repository");
  });

  test("counts state-machine flag and status signals", () => {
    expect(
      summarizeStateMachineReport({
        repos: [
          {
            scanned: 9,
            more: 0,
            files: [
              { signals: [{ kind: "flags" }, { kind: "status" }] },
              { signals: [{ kind: "flags" }] },
            ],
          },
        ],
      }),
    ).toEqual({
      scannedFiles: 9,
      leadFiles: 2,
      flagSignals: 2,
      statusSignals: 1,
    });
  });

  test("derives workspace topology from dependency-cruiser modules", () => {
    const module = (source: string, resolved: readonly string[]) => ({
      source,
      dependencies: resolved.map((path) => ({ resolved: path })),
    });
    const reading = summarizeDependencyReport(
      {
        modules: [
          module("packages/app/src/a.ts", [
            "packages/sdk/src/index.ts",
            "packages/ui/src/button.ts",
            "packages/app/src/b.ts",
            "react",
          ]),
          module("packages/app/src/b.ts", ["packages/sdk/src/other.ts"]),
          module("packages/ui/src/button.ts", ["packages/sdk/src/index.ts"]),
          module("packages/sdk/src/index.ts", []),
        ],
        summary: { violations: [{}, {}] },
      },
      12,
    );
    expect(reading).toEqual({
      modules: 4,
      dependencies: 6,
      packages: 3,
      subsystems: 12,
      crossPackageEdges: 3,
      maxFanIn: { package: "sdk", count: 2 },
      maxFanOut: { package: "app", count: 2 },
      violations: 2,
    });
  });

  test("reads tool pins, sums asset sizes, and parses collector flags", () => {
    expect(readToolPins('[tools]\nrust = "1.99.1"\nbun = "1.4.3"\n')).toEqual({
      bun: "1.4.3",
      rust: "1.99.1",
    });
    expect(readToolPins("")).toEqual({ bun: null, rust: null });
    expect(sumByteSizes([])).toBeNull();
    expect(
      sumByteSizes([
        { raw: 10, gzip: 4 },
        { raw: 5, gzip: 2 },
      ]),
    ).toEqual({ raw: 15, gzip: 6 });
    expect(parseCollectCodeHealthArgs([])).toEqual({
      full: false,
      ref: "HEAD",
      analysis: "weekly",
      footprint: "monthly",
    });
    expect(
      parseCollectCodeHealthArgs([
        "--full",
        "--ref",
        "origin/main",
        "--no-analysis",
        "--footprint",
        "weekly",
      ]),
    ).toEqual({
      full: true,
      ref: "origin/main",
      analysis: null,
      footprint: "weekly",
    });
    expect(() => parseCollectCodeHealthArgs(["--ref", "--full"])).toThrow(
      "git revision",
    );
    expect(() => parseCollectCodeHealthArgs(["--footprint", "daily"])).toThrow(
      "weekly",
    );
    expect(() => parseCollectCodeHealthArgs(["--nope"])).toThrow("Unknown");
  });
});

describe("code health view", () => {
  test("renders KPIs, charts from the first reading, and sampled tables", () => {
    const history = codeHealthHistory({
      analysis: [
        {
          date: "2026-12-21",
          revision: rev("b"),
          deslop: null,
          stateMachines: {
            scannedFiles: 5,
            leadFiles: 3,
            flagSignals: 2,
            statusSignals: 1,
          },
          dependencies: {
            modules: 40,
            dependencies: 90,
            packages: 6,
            subsystems: null,
            crossPackageEdges: 11,
            maxFanIn: { package: "client-sdk", count: 4 },
            maxFanOut: null,
            violations: 0,
          },
        },
      ],
      footprint: [
        {
          date: "2026-12-21",
          revision: rev("c"),
          coreWasm: { raw: 2048, gzip: 1024 },
          engineWasm: null,
          sqliteWasm: null,
          webJs: null,
          webCss: null,
        },
      ],
    });
    const html = renderCodeHealthView(history);
    expect(html).toContain('id="ch-chart-tests"');
    expect(html).toContain('id="ch-chart-postgres"');
    expect(html).toContain("OpenAPI response fields");
    expect(html).toContain("No readings yet.");
    expect(html).toContain('id="health-dependencies"');
    expect(html).toContain("<code>client-sdk</code> 4");
    expect(html).toContain('id="health-footprint"');
    expect(html).toContain(">1.0 KB<");
    expect(html).toContain("— / 3");
    expect(codeHealthSummary(history)).toBe(
      "6 tests and 2 Postgres tables as of Dec 21, 2026",
    );
  });

  test("renders an empty history without charts", () => {
    const html = renderCodeHealthView(codeHealthHistory({ days: [] }));
    expect(html).toContain("No code health readings recorded yet.");
    expect(codeHealthSummary(codeHealthHistory({ days: [] }))).toBe("");
  });
});
