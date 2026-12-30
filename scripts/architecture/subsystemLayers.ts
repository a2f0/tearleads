import type { TypeScriptApi } from "../lib/typescriptApi";
import { clientSdkLayers } from "./clientSdkLayers";
import { clientSdkSubsystems } from "./clientSdkSubsystems";
import {
  listSubsystemFiles,
  ownerOf,
  readImports,
  runtimeModuleSpecifiers,
  type SubsystemImport,
} from "./subsystemImports";
import type { Subsystem, SubsystemLayers } from "./subsystemTypes";

interface LayerPosition {
  readonly layer: number;
  readonly rank: number;
}

function layerPositions(layers: SubsystemLayers): Map<string, LayerPosition> {
  const positions = new Map<string, LayerPosition>();
  layers.forEach((names, layer) => {
    for (const name of names) {
      if (!positions.has(name)) {
        positions.set(name, { layer, rank: positions.size });
      }
    }
  });
  return positions;
}

function manifestViolations(
  layers: SubsystemLayers,
  registry: readonly Subsystem[],
): string[] {
  const known = new Set(registry.map((subsystem) => subsystem.name));
  const seen = new Set<string>();
  const violations: string[] = [];
  for (const name of layers.flat()) {
    if (!known.has(name)) {
      violations.push(`subsystem layers name unknown subsystem ${name}`);
    } else if (seen.has(name)) {
      violations.push(`${name} appears more than once in the subsystem layers`);
    }
    seen.add(name);
  }
  for (const { name } of registry) {
    if (!seen.has(name)) {
      violations.push(`${name} has no subsystem layer`);
    }
  }
  return violations;
}

/**
 * Runtime imports into a subsystem that is not ranked below the importer's,
 * plus layer manifest errors. `registry` is the set of rows `layers` must
 * cover.
 */
export function findLayerViolations(params: {
  imports: readonly SubsystemImport[];
  layers: SubsystemLayers;
  registry: readonly Subsystem[];
}): string[] {
  const positions = layerPositions(params.layers);
  const backEdges = new Set<string>();
  const violations: string[] = [];
  for (const { from, to } of params.imports) {
    const importer = ownerOf(params.registry, from);
    const target = ownerOf(params.registry, to);
    const importerPosition = importer && positions.get(importer.name);
    const targetPosition = target && positions.get(target.name);
    const edge = `${from} -> ${to}`;
    if (
      importerPosition === undefined ||
      targetPosition === undefined ||
      importer === target ||
      targetPosition.rank < importerPosition.rank ||
      backEdges.has(edge)
    ) {
      continue;
    }
    backEdges.add(edge);
    violations.push(
      `${from} imports ${to}, but ${importer?.name} (L${importerPosition.layer}) sits below ${target?.name} (L${targetPosition.layer}) in the subsystem layers`,
    );
  }
  return [
    ...violations.sort(),
    ...manifestViolations(params.layers, params.registry),
  ];
}

export async function findSubsystemLayerViolations(
  api: TypeScriptApi,
): Promise<string[]> {
  const files = await listSubsystemFiles(clientSdkSubsystems, () => true);
  return findLayerViolations({
    imports: await readImports(api, files, runtimeModuleSpecifiers),
    layers: clientSdkLayers,
    registry: clientSdkSubsystems,
  });
}
