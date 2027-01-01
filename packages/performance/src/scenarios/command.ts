import { resolve } from "node:path";
import { defaultProfileHost, executeProfileCommand } from "../profileRunner";
import type { ProfileHostBase } from "../profileSummary";
import { discoverScenarios, type Scenario, selectScenarios } from "./discover";
import { formatScenarioComparison, formatScenarioReport } from "./markdown";
import { scenarioUsage } from "./options";
import {
  loadScenarioReport,
  type ScenarioReport,
  type ScenarioRun,
  scenarioBoundary,
} from "./report";
import { runScenario, type ScenarioRunInput } from "./run";
import { compareScenarios, summarizeScenarios } from "./summary";

/** What `perf:scenarios` runs against; tests replace discovery and runner. */
export interface ScenarioHost extends ProfileHostBase<Scenario> {
  readonly runScenario: (input: ScenarioRunInput) => Promise<ScenarioRun>;
}

const defaultHost: ScenarioHost = {
  ...defaultProfileHost(discoverScenarios),
  runScenario,
};

function describeRun(run: ScenarioRun): string {
  const base = `${run.scenario} #${run.sample}: ${run.status}, ${(run.wallMs / 1000).toFixed(1)} s`;
  if (!run.http) return base;
  const parts = [
    `${run.http.requests} requests`,
    ...(run.http.truncated ? ["truncated"] : []),
    ...(run.http.conflicts > 0 ? [`${run.http.conflicts} 409s`] : []),
    `${run.http.requestBytes} B sent`,
    `${run.http.responseBytes} B received`,
    ...(run.statements.status === "captured"
      ? [
          `${run.statements.summary.statements} API stmts${run.statements.summary.truncated ? " (truncated)" : ""}`,
        ]
      : run.statements.status === "missing"
        ? ["API stmts missing"]
        : []),
    ...(run.clientSql?.status === "captured"
      ? [
          `${run.clientSql.summary.statements} client SQL${run.clientSql.summary.truncated ? " (truncated)" : ""}`,
        ]
      : run.clientSql?.status === "missing"
        ? ["client SQL missing"]
        : []),
    ...(run.payloadAudit?.status === "missing"
      ? ["payload audit missing"]
      : []),
  ];
  return `${base} (${parts.join(", ")})`;
}

/**
 * `perf:scenarios`: compares two saved reports, or profiles bob-and-alice
 * scenarios and saves JSON and Markdown reports. Exits 1 on any failure.
 */
export async function runScenarioCommand(
  args: string[],
  host = defaultHost,
): Promise<number> {
  return executeProfileCommand(args, host, {
    filterFlag: "scenario",
    usage: scenarioUsage,
    filePrefix: "scenarios",
    pluralNoun: "scenarios",
    select: selectScenarios,
    loadReport: loadScenarioReport,
    runItem: ({ item, sample, name, logsDir, log, captures }) =>
      host.runScenario({
        scenario: item,
        sample,
        log,
        httpCapture: resolve(logsDir, `${name}.http.jsonl`),
        ...captures,
      }),
    describeRun,
    buildReport: (
      context,
      filters,
      reportOptions,
      runs,
      status,
    ): ScenarioReport => ({
      schemaVersion: 1,
      scenario: "bob-and-alice-scenarios",
      ...context,
      updatedAt: new Date().toISOString(),
      status,
      options: { scenarios: filters, ...reportOptions },
      boundary: scenarioBoundary,
      summary: summarizeScenarios(runs),
      runs,
    }),
    formatReport: formatScenarioReport,
    compareReports: (before, after, labels) =>
      formatScenarioComparison(
        compareScenarios(before.summary, after.summary),
        labels,
      ),
  });
}
