import type { ArchitectureCheckResult } from "./checkFactories";
import { findStaleTestTierBaselineEntries } from "./clientSdkTestTierBaseline";
import testTierBaseline from "./clientSdkTestTierBaseline.json";
import { cruiseDependencies } from "./dependencyCruise";
import { clientSdkTestTierRules } from "./dependencyCruiserClientSdkRules";
import {
  createDependencyCruiserOptions,
  dependencyCruiserEntryPoints,
} from "./dependencyCruiserConfig";
import { findDependencyCruiserGraphHealthViolations } from "./dependencyCruiserGraphHealth";

export async function runDependencyCruiserCheck(): Promise<ArchitectureCheckResult> {
  const { graph, report } = await cruiseDependencies(
    dependencyCruiserEntryPoints,
    createDependencyCruiserOptions(),
  );

  const graphHealthViolations = findDependencyCruiserGraphHealthViolations(
    graph,
    dependencyCruiserEntryPoints,
  );
  const staleTestTierEntries = findStaleTestTierBaselineEntries(
    graph,
    clientSdkTestTierRules,
    testTierBaseline,
  );
  const formattedOutput =
    typeof report.output === "string" ? report.output.trim() : "";
  const graphHealthOutput =
    graphHealthViolations.length === 0
      ? ""
      : [
          "error dependency-cruiser-graph-is-complete: dependency-cruiser must retain every workspace plus known npm and cross-workspace edges.",
          ...graphHealthViolations.map((violation) => `  ${violation}`),
        ].join("\n");
  const staleTestTierOutput =
    staleTestTierEntries.length === 0
      ? ""
      : [
          "error client-sdk-test-tier-baseline-is-current: the test-tier baseline only shrinks; drop entries that no longer violate.",
          ...staleTestTierEntries.map((entry) => `  ${entry}`),
        ].join("\n");
  const output = [formattedOutput, graphHealthOutput, staleTestTierOutput]
    .filter((value) => value.length > 0)
    .join("\n");

  return {
    failed:
      report.exitCode !== 0 ||
      graphHealthViolations.length > 0 ||
      staleTestTierEntries.length > 0,
    output,
  };
}
