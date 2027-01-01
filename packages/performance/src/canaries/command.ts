import { defaultProfileHost, executeProfileCommand } from "../profileRunner";
import type { ProfileHostBase } from "../profileSummary";
import { type Canary, discoverCanaries, selectCanaries } from "./discover";
import { formatCanaryReport, formatComparison } from "./markdown";
import { canaryUsage } from "./options";
import {
  type CanaryReport,
  type CanaryRun,
  canaryBoundary,
  loadCanaryReport,
} from "./report";
import { type CanaryRunInput, runCanary } from "./run";
import { phaseStatementCount } from "./runStatements";
import { comparePhases, summarizePhases } from "./summary";

/** What `perf:canaries` runs against; tests replace the canaries. */
export interface CanaryHost extends ProfileHostBase<Canary> {
  readonly runCanary: (input: CanaryRunInput) => Promise<CanaryRun>;
}

const defaultHost: CanaryHost = {
  ...defaultProfileHost(discoverCanaries),
  runCanary,
};

function describeRun(run: CanaryRun): string {
  const lines = [
    `${run.canary} #${run.sample}: ${run.status}, ${(run.wallMs / 1000).toFixed(1)} s`,
  ];
  for (const [index, phase] of run.phases.entries()) {
    const statements = phaseStatementCount(run.statements, index);
    lines.push(
      `  ${phase.total} requests, ${phase.bodyBytes.request} B sent, ${phase.bodyBytes.response} B received${statements === undefined ? "" : `, ${statements} statements`}: ${phase.label}`,
    );
  }
  if (run.statements.status === "unmatched")
    lines.push(
      `  The statement capture is missing, unreadable, or its phase markers do not match the profile; no per-phase statements. Capture: ${run.statements.capture}`,
    );
  return lines.join("\n");
}

/**
 * `perf:canaries`: compares two saved reports, or runs the canaries and
 * saves a report. Exits 1 when any run did not pass.
 */
export async function runCanaryCommand(
  args: string[],
  host = defaultHost,
): Promise<number> {
  return executeProfileCommand(args, host, {
    filterFlag: "canary",
    usage: canaryUsage,
    filePrefix: "canaries",
    pluralNoun: "canaries",
    select: selectCanaries,
    loadReport: loadCanaryReport,
    runItem: ({ item, sample, log, captures }) =>
      host.runCanary({
        canary: item,
        sample,
        log,
        ...(captures.statements && { capture: captures.statements }),
        ...(captures.clientSql && { clientSql: captures.clientSql }),
        ...(captures.payloadAudit && { payloadAudit: captures.payloadAudit }),
      }),
    describeRun,
    buildReport: (
      context,
      filters,
      reportOptions,
      runs,
      status,
    ): CanaryReport => ({
      schemaVersion: 2,
      scenario: "request-volume-canaries",
      ...context,
      updatedAt: new Date().toISOString(),
      status,
      options: { canaries: filters, ...reportOptions },
      boundary: canaryBoundary,
      // A failed run's phases would skew the ranges; its log shows them.
      summary: summarizePhases(runs.filter((run) => run.status === "passed")),
      runs,
    }),
    formatReport: formatCanaryReport,
    compareReports: (before, after, labels) =>
      formatComparison(comparePhases(before.summary, after.summary), labels),
  });
}
