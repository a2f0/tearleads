import type { TypeScriptApi } from "../lib/typescriptApi";
import {
  allModuleSpecifiers,
  listSubsystemFiles,
  matchesPath,
  ownerOf,
  readImports,
  type SubsystemImport,
} from "./subsystemImports";
import { subsystems } from "./subsystems";
import type { Subsystem } from "./subsystemTypes";

function isOutsideSurface(
  importer: Subsystem | undefined,
  target: Subsystem | undefined,
  filePath: string,
): target is Subsystem & { surface: readonly string[] } {
  return (
    target?.surface !== undefined &&
    importer !== undefined &&
    importer !== target &&
    !target.surface.some((path) => matchesPath(filePath, path))
  );
}

function unmatchedSurfaceEntries(
  registry: readonly Subsystem[],
  files: readonly string[],
): string[] {
  return registry.flatMap((subsystem) =>
    (subsystem.surface ?? []).flatMap((entry) => {
      const owned = subsystem.paths.some((path) =>
        entry.endsWith("/") ? entry.startsWith(path) : matchesPath(entry, path),
      );
      if (!owned) {
        return [
          `${subsystem.name}: surface entry ${entry} is outside its paths`,
        ];
      }
      return files.some((filePath) => matchesPath(filePath, entry))
        ? []
        : [`${subsystem.name}: surface entry ${entry} matches no file`];
    }),
  );
}

/**
 * Imports that enter another subsystem outside its declared surface, plus
 * surface entries that name nothing in their subsystem.
 */
export function findSurfaceViolations(params: {
  files: readonly string[];
  imports: readonly SubsystemImport[];
  registry: readonly Subsystem[];
}): string[] {
  const seen = new Set<string>();
  const violations: string[] = [];
  for (const { from, to } of params.imports) {
    const target = ownerOf(params.registry, to);
    const edge = `${from} -> ${to}`;
    if (
      !isOutsideSurface(ownerOf(params.registry, from), target, to) ||
      seen.has(edge)
    ) {
      continue;
    }
    seen.add(edge);
    violations.push(
      `${from} imports ${to}, which is outside ${target.name}'s surface`,
    );
  }
  return [
    ...violations.sort(),
    ...unmatchedSurfaceEntries(params.registry, params.files),
  ];
}

async function listSurfaceCheckedFiles(): Promise<string[]> {
  const enforcedPackages = new Set(
    subsystems
      .filter((subsystem) => subsystem.surface !== undefined)
      .map((subsystem) => subsystem.package),
  );
  return listSubsystemFiles(subsystems, (owner) =>
    enforcedPackages.has(owner.package),
  );
}

export async function findSubsystemSurfaceViolations(
  api: TypeScriptApi,
): Promise<string[]> {
  const files = await listSurfaceCheckedFiles();
  return findSurfaceViolations({
    files,
    imports: await readImports(api, files, allModuleSpecifiers),
    registry: subsystems,
  });
}
