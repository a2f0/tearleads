import { readFile } from "node:fs/promises";
import { isSweepSuiteName, type SweepSuiteName } from "../sweep/suites";

function field(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null
    ? Reflect.get(value, name)
    : undefined;
}

/**
 * The report each suite of a `perf:sweep` run saved. A sweep with a failed
 * or skipped suite is refused: recording it would leave a dimension out of
 * the snapshot without saying so.
 */
export async function loadSweepReports(
  path: string,
): Promise<Partial<Record<SweepSuiteName, string>>> {
  const manifest: unknown = JSON.parse(await readFile(path, "utf8"));
  const suites = field(manifest, "suites");
  const named = field(manifest, "reports");
  if (
    field(manifest, "scenario") !== "measurement-sweep" ||
    !Array.isArray(suites) ||
    typeof named !== "object" ||
    named === null
  ) {
    throw new Error(`${path} is not a perf:sweep manifest.`);
  }
  const incomplete = suites
    .filter((suite) => field(suite, "status") !== "passed")
    .map((suite) => String(field(suite, "suite")));
  if (incomplete.length > 0) {
    throw new Error(
      `The sweep at ${path} is incomplete (${incomplete.join(", ")}); rerun those suites before recording.`,
    );
  }
  const reports: Partial<Record<SweepSuiteName, string>> = {};
  for (const [suite, report] of Object.entries(named)) {
    if (!isSweepSuiteName(suite) || typeof report !== "string") {
      throw new Error(`${path} names an unreadable report for '${suite}'.`);
    }
    reports[suite] = report;
  }
  return reports;
}
