import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { apiSubsystems } from "./apiSubsystems";
import { appDomainSubsystems } from "./appDomainSubsystems";
import { appSubsystems } from "./appSubsystems";
import { clientSdkSubsystems } from "./clientSdkSubsystems";
import {
  packageSourcePath,
  productionSourceFilePattern,
  testFilePattern,
} from "./dependencySourceRoots";
import type { Subsystem } from "./subsystemTypes";

export const subsystems: readonly Subsystem[] = [
  ...apiSubsystems,
  ...clientSdkSubsystems,
  ...appDomainSubsystems,
  ...appSubsystems,
];

/**
 * Source roots whose production files must each map to exactly one subsystem.
 * The registry is rolled out package by package; add a package's source path
 * here once every one of its production files is claimed in `subsystems`.
 */
export const registeredSubsystemSourcePaths: readonly string[] = [
  packageSourcePath.api,
  packageSourcePath.clientSdk,
  packageSourcePath.appDomain,
  packageSourcePath.app,
];

/**
 * Product mini-app directory names, derived from the app subsystem rows so the
 * list cannot drift from what is on disk: the coverage check guarantees every
 * `mini-apps/<name>/` directory is claimed by a subsystem, so a newly added
 * mini-app appears here automatically. Consumed by `lintArchitecture.ts` to
 * build the mini-app bus boundary check.
 */
export const miniAppNames: readonly string[] = [
  ...new Set(
    subsystems
      .flatMap((subsystem) => subsystem.paths)
      // Match the first dir segment under mini-apps/ anywhere in the path (not
      // anchored at the end), so a future nested subsystem path like
      // mini-apps/explorer/detail/ still yields "explorer" rather than silently
      // dropping it. Exact files (mini-apps/registry.ts) lack the trailing slash and
      // are correctly ignored.
      .map((path) => /\/mini-apps\/([^/]+)\//.exec(path)?.[1])
      .filter((name): name is string => name !== undefined),
  ),
].sort();

/** Subsystems that own the given production source file (ideally exactly one). */
export function subsystemsForFile(filePath: string): Subsystem[] {
  return subsystems.filter((subsystem) =>
    subsystem.paths.some((path) =>
      path.endsWith("/") ? filePath.startsWith(path) : filePath === path,
    ),
  );
}

async function listProductionSourceFiles(dirPath: string): Promise<string[]> {
  const entries = await readdir(dirPath, { withFileTypes: true });
  const nestedFiles = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = join(dirPath, entry.name);

      if (entry.isDirectory()) {
        return listProductionSourceFiles(entryPath);
      }

      return productionSourceFilePattern.test(entryPath) &&
        !testFilePattern.test(entryPath)
        ? [entryPath]
        : [];
    }),
  );

  return nestedFiles.flat();
}

export interface SubsystemCoverageViolation {
  filePath: string;
  matchedSubsystems: string[];
}

/**
 * Production files in a registered package that map to zero or more than one
 * subsystem. Surfaced by the `subsystem-registry-covers-every-source-file`
 * architecture check so a newly added file that finds no home fails lint.
 */
export async function findSubsystemCoverageViolations(): Promise<
  SubsystemCoverageViolation[]
> {
  const fileGroups = await Promise.all(
    registeredSubsystemSourcePaths.map(listProductionSourceFiles),
  );
  const sourceFiles = [...new Set(fileGroups.flat())].sort();

  return sourceFiles.flatMap((filePath) => {
    const matchedSubsystems = subsystemsForFile(filePath).map(
      (subsystem) => subsystem.name,
    );

    if (matchedSubsystems.length === 1) {
      return [];
    }

    return [{ filePath, matchedSubsystems }];
  });
}

const subsystemsDocsPath = "docs/subsystems.md";
const subsystemsDocsTableMarker = {
  end: "<!-- subsystems:end -->",
  start: "<!-- subsystems:start -->",
} as const;
const subsystemDocsRowPattern = /^\|\s*\*\*([^*]+)\*\*\s*\|/;

export interface SubsystemDocsViolation {
  detail: string;
  name: string;
}

/** Docs/manifest drift surfaced by `subsystem-registry-matches-docs`. */
export async function findSubsystemDocsViolations(): Promise<
  SubsystemDocsViolation[]
> {
  const content = await readFile(subsystemsDocsPath, "utf8");
  const startIndex = content.indexOf(subsystemsDocsTableMarker.start);
  const endIndex = content.indexOf(subsystemsDocsTableMarker.end);

  if (startIndex === -1 || endIndex === -1 || endIndex < startIndex) {
    return [
      {
        detail: `is missing the ${subsystemsDocsTableMarker.start} / ${subsystemsDocsTableMarker.end} registry markers`,
        name: subsystemsDocsPath,
      },
    ];
  }

  const tableSection = content.slice(startIndex, endIndex);
  const documentedNames = new Set(
    tableSection
      .split("\n")
      .map((line) => subsystemDocsRowPattern.exec(line)?.[1]?.trim())
      .filter((name): name is string => name !== undefined),
  );
  const manifestNames = new Set(subsystems.map((subsystem) => subsystem.name));

  const violations: SubsystemDocsViolation[] = [];
  for (const name of manifestNames) {
    if (!documentedNames.has(name)) {
      violations.push({
        detail:
          "is defined in scripts/architecture/subsystems.ts but has no row in the docs/subsystems.md registry table",
        name,
      });
    }
  }

  for (const name of documentedNames) {
    if (!manifestNames.has(name)) {
      violations.push({
        detail:
          "has a docs/subsystems.md registry row but is not defined in scripts/architecture/subsystems.ts",
        name,
      });
    }
  }

  return violations;
}
