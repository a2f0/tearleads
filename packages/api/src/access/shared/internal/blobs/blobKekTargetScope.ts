import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  type resolveCurrentContainerKekTargets,
  resolveCurrentContainerKekTargetsWithPathsMapped,
} from "../containerKekTargets";
import type { getCurrentAccessManifestHeads } from "../manifests/accessManifestHeadReads";
import type { listAccessManifestDocumentLinkProjections } from "../manifests/accessManifestProjectionReads";

export type AccessManifestHeadMap = Awaited<
  ReturnType<typeof getCurrentAccessManifestHeads>
>;
export type ContainerKekTargetMap = Awaited<
  ReturnType<typeof resolveCurrentContainerKekTargets>
>;
export type DocumentLinkRows = Awaited<
  ReturnType<typeof listAccessManifestDocumentLinkProjections>
>;

/**
 * Limits strict parent-edge enforcement and container-ID diagnostics to the
 * mutated document or attachment binding so unrelated sibling bindings on a
 * shared blob cannot block writes or leak inaccessible container UUIDs.
 */
export interface ResolveBlobKekTargetsOptions {
  readonly strictBindingId?: string | undefined;
  readonly strictDocumentId?: string | undefined;
}

export function resolveStrictContainerIds(input: {
  readonly activeBindings: readonly {
    readonly bindingId: string;
    readonly documentId: string;
  }[];
  readonly documentHeadById: AccessManifestHeadMap;
  readonly linkRowsByManifestHash: ReadonlyMap<string, DocumentLinkRows>;
  readonly options: ResolveBlobKekTargetsOptions | undefined;
}): Set<string> | undefined {
  const { options } = input;
  if (!options?.strictDocumentId && !options?.strictBindingId) return undefined;

  const ids = new Set<string>();
  for (const binding of input.activeBindings) {
    if (
      options.strictDocumentId &&
      binding.documentId !== options.strictDocumentId
    ) {
      continue;
    }
    if (
      options.strictBindingId &&
      binding.bindingId !== options.strictBindingId
    ) {
      continue;
    }
    const head = input.documentHeadById.get(binding.documentId);
    if (!head) continue;
    for (const row of input.linkRowsByManifestHash.get(head.manifestHash) ??
      []) {
      ids.add(row.containerId);
    }
  }
  return ids;
}

export async function prefetchResolvedContainerTargets<E extends Error>(input: {
  readonly allowHistoricalParentEpochs: boolean;
  readonly containerIds: readonly string[];
  readonly createError: (message: string, status: 404 | 409) => E;
  readonly executor: DatabaseSession;
  readonly isTargetError: (error: unknown) => boolean;
  readonly strictContainerIds: ReadonlySet<string> | undefined;
}): Promise<{
  readonly containerPaths: Record<string, readonly string[]>;
  readonly containerTargetById: ContainerKekTargetMap;
} | null> {
  try {
    const targets: ContainerKekTargetMap = new Map();
    const paths: Record<string, readonly string[]> = {};
    // Each root can expand to 100 path nodes, with three history binds per node.
    for (let offset = 0; offset < input.containerIds.length; offset += 100) {
      const batch = await resolveCurrentContainerKekTargetsWithPathsMapped(
        input.containerIds.slice(offset, offset + 100),
        input.executor,
        input.createError,
        input.allowHistoricalParentEpochs,
        input.strictContainerIds,
      );
      for (const [id, target] of batch.targetsById) {
        targets.set(id, target);
      }
      Object.assign(paths, batch.containerPaths);
    }
    return { containerPaths: paths, containerTargetById: targets };
  } catch (error) {
    if (!input.isTargetError(error)) throw error;
    return null;
  }
}

export async function loadIdChunks<T>(
  ids: readonly string[],
  load: (chunk: readonly string[]) => Promise<readonly T[]>,
): Promise<T[]> {
  const rows: T[] = [];
  for (let offset = 0; offset < ids.length; offset += 500) {
    rows.push(...(await load(ids.slice(offset, offset + 500))));
  }
  return rows;
}
