import { readFile } from "node:fs/promises";
import {
  isSweepSuiteName,
  type SweepSuiteName,
  sweepSuiteNames,
} from "../sweep/suites";

function field(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null
    ? Reflect.get(value, name)
    : undefined;
}

export type SweepReportPaths = Partial<Record<SweepSuiteName, string>>;

/**
 * The five sweep report paths of a snapshot: each from `flags` when a flag
 * named it, otherwise from the `perf:sweep` manifest at `path`. A flag wins,
 * so a suite rerun after the sweep replaces or completes it. Every suite must
 * have a report from one or the other: a suite that failed, was skipped, or
 * never ran would otherwise leave its dimension out of the snapshot without
 * saying so.
 */
export async function reportPathsWithSweep(
  path: string,
  flags: SweepReportPaths,
): Promise<SweepReportPaths> {
  const manifest: unknown = JSON.parse(await readFile(path, "utf8"));
  const named = field(manifest, "reports");
  if (
    field(manifest, "scenario") !== "measurement-sweep" ||
    typeof named !== "object" ||
    named === null
  ) {
    throw new Error(`${path} is not a perf:sweep manifest.`);
  }
  const reports: SweepReportPaths = {};
  for (const [suite, report] of Object.entries(named)) {
    if (!isSweepSuiteName(suite) || typeof report !== "string") {
      throw new Error(`${path} names an unreadable report for '${suite}'.`);
    }
    reports[suite] = report;
  }
  for (const suite of sweepSuiteNames) {
    const flag = flags[suite];
    if (flag !== undefined) reports[suite] = flag;
  }
  const missing = sweepSuiteNames.filter(
    (suite) => reports[suite] === undefined,
  );
  if (missing.length > 0) {
    throw new Error(
      `The sweep at ${path} has no report for ${missing.join(", ")}: rerun ` +
        "those suites with perf:sweep --suite and pass each report by flag, or sweep again.",
    );
  }
  return reports;
}
