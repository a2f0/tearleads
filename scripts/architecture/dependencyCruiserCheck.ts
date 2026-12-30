import type { ArchitectureCheckResult } from "./checkFactories";
import { cruiseDependencies } from "./dependencyCruise";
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
  const formattedOutput =
    typeof report.output === "string" ? report.output.trim() : "";
  const graphHealthOutput =
    graphHealthViolations.length === 0
      ? ""
      : [
          "error dependency-cruiser-graph-is-complete: dependency-cruiser must retain every workspace plus known npm and cross-workspace edges.",
          ...graphHealthViolations.map((violation) => `  ${violation}`),
        ].join("\n");
  const output = [formattedOutput, graphHealthOutput]
    .filter((value) => value.length > 0)
    .join("\n");

  return {
    failed: report.exitCode !== 0 || graphHealthViolations.length > 0,
    output,
  };
}
