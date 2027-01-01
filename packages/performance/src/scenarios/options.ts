import { parseProfileOptionsWith, profileCliConfig } from "../profileRunner";
import type { ProfileOptionsFor } from "../profileSummary";

export type ScenarioOptions = ProfileOptionsFor<"scenarios">;

export const scenarioCliConfig = profileCliConfig("scenario", "scenarios");

export const scenarioUsage = `Profile packages/bob-and-alice end-to-end multi-party scenarios.

bun run perf:scenarios [--scenario <name>]... [--samples 1..5] [--baseline <report.json>]
                       [--statements [--param-hash]] [--client-statements]
                       [--payload-audit [--stacks]]
bun run perf:scenarios --compare <before.json> <after.json>

Discovers every scenario under packages/bob-and-alice/src/scenarios, runs each
file on its own with HTTP and harness operation capture on (API_DATABASE=memory
unless set), and saves per-scenario request counts, 409 conflicts, wire bytes,
route breakdowns, and optional API SQL, client SQLite, and payload-audit
summaries under .test_files/performance/ as JSON and Markdown. --scenario keeps
scenarios whose name contains the text, ignoring case. --baseline compares this
run with an earlier report; --compare only compares two saved reports.`;

export function parseScenarioOptions(args: string[]): ScenarioOptions | null {
  return parseProfileOptionsWith(
    args,
    scenarioCliConfig,
    (common, scenarios) => ({
      mode: "run",
      scenarios,
      ...common,
    }),
  );
}
