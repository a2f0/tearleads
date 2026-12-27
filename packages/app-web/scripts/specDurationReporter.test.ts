import { expect, test } from "bun:test";
import type {
  FullConfig,
  Suite,
  TestCase,
  TestResult,
} from "@playwright/test/reporter";
import SpecDurationReporter, {
  formatSpecDurations,
} from "./specDurationReporter";

test("lists spec files slowest first with their summed time and test count", () => {
  expect(
    formatSpecDurations([
      { project: "chromium", file: "app.spec.ts", durationMs: 4_250, tests: 3 },
      {
        project: "webkit",
        file: "settings-preview.spec.ts",
        durationMs: 61_040,
        tests: 1,
      },
    ]),
  ).toEqual([
    "   61.0s  webkit    settings-preview.spec.ts (1 test)",
    "    4.3s  chromium  app.spec.ts (3 tests)",
  ]);
});

test("attributes helper-defined tests to their owning spec file and uses TEARLEADS_E2E_SHARD", () => {
  const shardEnvKey = "TEARLEADS_E2E_SHARD";
  const previous = process.env[shardEnvKey];
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
  process.env[shardEnvKey] = "2/4";
  try {
    const reporter = new SpecDurationReporter();
    reporter.onBegin({ rootDir: "/repo/e2e" } as FullConfig);
    const fileSuite = {
      type: "file",
      location: { file: "/repo/e2e/production-build.spec.ts" },
      project: () => ({ name: "chromium" }),
    } as unknown as Suite;
    const describeSuite = {
      type: "describe",
      parent: fileSuite,
      project: () => ({ name: "chromium" }),
    } as unknown as Suite;
    const helperTest = {
      parent: describeSuite,
      location: { file: "/repo/e2e/releaseUpdateTests.ts" },
    } as unknown as TestCase;
    reporter.onTestEnd(helperTest, { duration: 12_300 } as TestResult);
    reporter.onEnd();
    expect(lines.join("\n")).toContain(
      "Spec durations in shard 2/4 (summed test time, slowest first):",
    );
    expect(lines.join("\n")).toContain(
      "12.3s  chromium  production-build.spec.ts (1 test)",
    );
  } finally {
    console.log = originalLog;
    if (previous === undefined) delete process.env[shardEnvKey];
    else process.env[shardEnvKey] = previous;
  }
});
