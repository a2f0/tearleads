import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { attachmentBindings } from "@tearleads/api-shared/schema";
import {
  type BlobContentKeyTarget,
  computeBlobAccessManifestHash,
  computeBlobContentKeyTargetHash,
} from "@tearleads/crypto";
import { and, asc, inArray, isNull } from "drizzle-orm";
import { compareStrings, uniqueSortedStrings } from "../../../utils/array";
import { getCurrentAccessManifestHeads } from "./accessManifestHeadReads";
import { listAccessManifestDocumentLinkProjections } from "./accessManifestProjectionReads";
import {
  type resolveCurrentContainerKekTargets,
  resolveCurrentContainerKekTargetsWithPathsMapped,
} from "./containerKekTargets";

export class BlobKekTargetError extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409,
  ) {
    super(message);
    this.name = "BlobKekTargetError";
  }
}

interface ResolvedBlobKekTargets {
  readonly blobId: string;
  readonly containerPaths: Readonly<Record<string, readonly string[]>>;
  readonly organizationId: string;
  readonly activeBindingIds: readonly string[];
  readonly documentManifestHashes: readonly string[];
  readonly linkedContainerManifestHashes: readonly string[];
  readonly linkedContainerKeyEpochIds: readonly string[];
  readonly targets: readonly BlobContentKeyTarget[];
  readonly blobKeyTargetHash: string;
  readonly blobAccessManifestHash: string;
}

function blobTargetKey(target: BlobContentKeyTarget): string {
  return `${target.bindingId}:${target.documentId}:${target.containerId}:${target.containerKeyEpochId}`;
}

function sortBlobTargets(
  targets: readonly BlobContentKeyTarget[],
): BlobContentKeyTarget[] {
  return [...targets].sort((left, right) =>
    compareStrings(blobTargetKey(left), blobTargetKey(right)),
  );
}

async function listActiveAttachmentBindings(
  blobIds: readonly string[],
  executor: DatabaseSession,
) {
  return executor
    .select({
      bindingId: attachmentBindings.id,
      documentId: attachmentBindings.documentId,
      blobId: attachmentBindings.blobId,
      attachmentEventHash: attachmentBindings.attachmentEventHash,
      documentManifestHash: attachmentBindings.documentManifestHash,
    })
    .from(attachmentBindings)
    .where(
      and(
        inArray(attachmentBindings.blobId, blobIds),
        isNull(attachmentBindings.detachedAt),
      ),
    )
    .orderBy(asc(attachmentBindings.id));
}

type ActiveAttachmentBinding = Awaited<
  ReturnType<typeof listActiveAttachmentBindings>
>[number];
type AccessManifestHeadMap = Awaited<
  ReturnType<typeof getCurrentAccessManifestHeads>
>;
type ContainerKekTargetMap = Awaited<
  ReturnType<typeof resolveCurrentContainerKekTargets>
>;
type DocumentLinkRows = Awaited<
  ReturnType<typeof listAccessManifestDocumentLinkProjections>
>;

function groupDocumentLinksByManifestHash(
  linkRows: DocumentLinkRows,
): Map<string, DocumentLinkRows> {
  const linkRowsByManifestHash = new Map<string, DocumentLinkRows>();
  for (const linkRow of linkRows) {
    const rows = linkRowsByManifestHash.get(linkRow.manifestHash);
    if (rows) rows.push(linkRow);
    else linkRowsByManifestHash.set(linkRow.manifestHash, [linkRow]);
  }
  return linkRowsByManifestHash;
}

function assertBindingHasSignedEvent(binding: ActiveAttachmentBinding): void {
  if (!binding.attachmentEventHash || !binding.documentManifestHash) {
    throw new BlobKekTargetError(
      "Blob attachment binding is missing a signed attachment event",
      409,
    );
  }
}

function documentManifestHashesForBindings(input: {
  readonly activeBindings: readonly ActiveAttachmentBinding[];
  readonly documentHeadById: AccessManifestHeadMap;
}): {
  readonly documentManifestHashes: string[];
  readonly documentManifestHashesByDocumentId: ReadonlyMap<string, string>;
  readonly organizationId: string;
} {
  const documentManifestHashes: string[] = [];
  const documentManifestHashesByDocumentId = new Map<string, string>();
  const organizationIds = new Set<string>();
  for (const binding of input.activeBindings) {
    const documentHead = input.documentHeadById.get(binding.documentId);
    if (!documentHead) {
      throw new BlobKekTargetError(
        "Blob KEK target is missing a linked document head",
        409,
      );
    }
    documentManifestHashesByDocumentId.set(
      binding.documentId,
      documentHead.manifestHash,
    );
    documentManifestHashes.push(documentHead.manifestHash);
    organizationIds.add(documentHead.organizationId);
  }
  if (organizationIds.size !== 1) {
    throw new BlobKekTargetError(
      "Blob KEK targets must stay within one organization",
      409,
    );
  }
  const organizationId = [...organizationIds][0];
  if (!organizationId) {
    throw new BlobKekTargetError(
      "Blob KEK target is missing a linked document organization",
      409,
    );
  }
  return {
    documentManifestHashes,
    documentManifestHashesByDocumentId,
    organizationId,
  };
}

/**
 * Rows several blobs' target resolutions share, read as sets before a per-blob
 * walk. Each blob still validates its own rows, in the caller's order, and
 * raises its own errors. A container set that fails to resolve is not cached,
 * so each blob resolves its own containers and fails inside its own item.
 */
export interface ResolveBlobKekTargetsOptions {
  readonly strictBindingId?: string | undefined;
  readonly strictDocumentId?: string | undefined;
}

function resolveStrictContainerIds(input: {
  readonly activeBindings: readonly ActiveAttachmentBinding[];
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
    )
      continue;
    if (
      options.strictBindingId &&
      binding.bindingId !== options.strictBindingId
    )
      continue;
    const head = input.documentHeadById.get(binding.documentId);
    if (!head) continue;
    for (const row of input.linkRowsByManifestHash.get(head.manifestHash) ?? [])
      ids.add(row.containerId);
  }
  return ids;
}

export interface BlobKekTargetPrefetch {
  readonly allowHistoricalParentEpochs: boolean;
  readonly bindingsByBlobId: ReadonlyMap<string, ActiveAttachmentBinding[]>;
  readonly containerPaths: Readonly<Record<string, readonly string[]>> | null;
  readonly containerTargetById: ContainerKekTargetMap | null;
  readonly documentHeadById: AccessManifestHeadMap;
  readonly linkRowsByManifestHash: ReadonlyMap<string, DocumentLinkRows>;
  readonly strictBindingId: string | undefined;
  readonly strictDocumentId: string | undefined;
}

async function prefetchResolvedContainerTargets(input: {
  readonly allowHistoricalParentEpochs: boolean;
  readonly containerIds: readonly string[];
  readonly executor: DatabaseSession;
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
        (message, status) => new BlobKekTargetError(message, status),
        input.allowHistoricalParentEpochs,
        input.strictContainerIds,
      );
      for (const [id, target] of batch.targetsById) targets.set(id, target);
      Object.assign(paths, batch.containerPaths);
    }
    return { containerPaths: paths, containerTargetById: targets };
  } catch (error) {
    if (!(error instanceof BlobKekTargetError)) throw error;
    return null;
  }
}

async function loadChunks<T>(
  ids: readonly string[],
  load: (chunk: readonly string[]) => Promise<readonly T[]>,
): Promise<T[]> {
  const rows: T[] = [];
  for (let offset = 0; offset < ids.length; offset += 500) {
    rows.push(...(await load(ids.slice(offset, offset + 500))));
  }
  return rows;
}

export async function prefetchBlobKekTargets(
  blobIds: readonly string[],
  executor: DatabaseSession,
  allowHistoricalParentEpochs = false,
  options?: ResolveBlobKekTargetsOptions,
): Promise<BlobKekTargetPrefetch> {
  const bindings = await loadChunks(uniqueSortedStrings(blobIds), (chunk) =>
    listActiveAttachmentBindings(chunk, executor),
  );
  const bindingsByBlobId = new Map<string, ActiveAttachmentBinding[]>();
  for (const binding of bindings) {
    const rows = bindingsByBlobId.get(binding.blobId);
    if (rows) rows.push(binding);
    else bindingsByBlobId.set(binding.blobId, [binding]);
  }
  const documentHeadById: AccessManifestHeadMap = new Map();
  const documentIds = uniqueSortedStrings(
    bindings.map((binding) => binding.documentId),
  );
  for (let offset = 0; offset < documentIds.length; offset += 500) {
    const heads = await getCurrentAccessManifestHeads(
      "document",
      documentIds.slice(offset, offset + 500),
      executor,
    );
    for (const [id, head] of heads) documentHeadById.set(id, head);
  }
  const hashes = uniqueSortedStrings(
    [...documentHeadById.values()].map((head) => head.manifestHash),
  );
  const linkRows = await loadChunks(hashes, (chunk) =>
    listAccessManifestDocumentLinkProjections(chunk, executor),
  );
  const linkRowsByManifestHash = groupDocumentLinksByManifestHash(linkRows);
  const strictContainerIds = allowHistoricalParentEpochs
    ? undefined
    : resolveStrictContainerIds({
        activeBindings: bindings,
        documentHeadById,
        linkRowsByManifestHash,
        options,
      });
  const prefetchedContainers = await prefetchResolvedContainerTargets({
    allowHistoricalParentEpochs,
    containerIds: uniqueSortedStrings(linkRows.map((row) => row.containerId)),
    executor,
    strictContainerIds,
  });
  return {
    allowHistoricalParentEpochs,
    bindingsByBlobId,
    containerPaths: prefetchedContainers?.containerPaths ?? null,
    containerTargetById: prefetchedContainers?.containerTargetById ?? null,
    documentHeadById,
    linkRowsByManifestHash,
    strictBindingId: options?.strictBindingId,
    strictDocumentId: options?.strictDocumentId,
  };
}

async function loadBatchedBlobKekTargetState(input: {
  readonly activeBindings: readonly ActiveAttachmentBinding[];
  readonly executor: DatabaseSession;
  readonly allowHistoricalParentEpochs: boolean;
  readonly options: ResolveBlobKekTargetsOptions | undefined;
  readonly prefetch: BlobKekTargetPrefetch | undefined;
}) {
  const { prefetch } = input;
  const documentIds = input.activeBindings.map((binding) => {
    assertBindingHasSignedEvent(binding);
    return binding.documentId;
  });
  const documentHeadById =
    prefetch?.documentHeadById ??
    (await getCurrentAccessManifestHeads(
      "document",
      documentIds,
      input.executor,
    ));
  const manifestInfo = documentManifestHashesForBindings({
    activeBindings: input.activeBindings,
    documentHeadById,
  });
  const linkRowsByManifestHash = prefetch
    ? prefetchedLinkRows(prefetch, manifestInfo.documentManifestHashes)
    : groupDocumentLinksByManifestHash(
        await listAccessManifestDocumentLinkProjections(
          manifestInfo.documentManifestHashes,
          input.executor,
        ),
      );
  const strictContainerIds = input.allowHistoricalParentEpochs
    ? undefined
    : resolveStrictContainerIds({
        activeBindings: input.activeBindings,
        documentHeadById,
        linkRowsByManifestHash,
        options: input.options,
      });
  const resolvedContainers =
    prefetch?.containerTargetById && prefetch.containerPaths
      ? {
          containerPaths: prefetch.containerPaths,
          targetsById: prefetch.containerTargetById,
        }
      : await resolveCurrentContainerKekTargetsWithPathsMapped(
          [...linkRowsByManifestHash.values()].flatMap((rows) =>
            rows.map((row) => row.containerId),
          ),
          input.executor,
          (message, status) => new BlobKekTargetError(message, status),
          input.allowHistoricalParentEpochs,
          strictContainerIds,
        );
  return {
    containerPaths: resolvedContainers.containerPaths,
    containerTargetById: resolvedContainers.targetsById,
    ...manifestInfo,
    linkRowsByManifestHash,
  };
}

function prefetchedLinkRows(
  prefetch: BlobKekTargetPrefetch,
  documentManifestHashes: readonly string[],
): Map<string, DocumentLinkRows> {
  return new Map(
    documentManifestHashes.flatMap((manifestHash) => {
      const rows = prefetch.linkRowsByManifestHash.get(manifestHash);
      return rows ? [[manifestHash, rows] as const] : [];
    }),
  );
}

function deriveTargetsForBinding(input: {
  readonly binding: ActiveAttachmentBinding;
  readonly containerTargetById: ContainerKekTargetMap;
  readonly documentLinkRows: DocumentLinkRows;
}): BlobContentKeyTarget[] {
  if (input.documentLinkRows.length === 0) {
    throw new BlobKekTargetError(
      "Document link-set manifest has no linked containers",
      409,
    );
  }
  return input.documentLinkRows.map((linkRow) => {
    const target = input.containerTargetById.get(linkRow.containerId);
    if (!target) {
      throw new BlobKekTargetError(
        "Blob KEK target is missing a linked container target",
        409,
      );
    }
    return {
      bindingId: input.binding.bindingId,
      documentId: input.binding.documentId,
      ...target,
    };
  });
}

function deriveTargetsForBindings(input: {
  readonly activeBindings: readonly ActiveAttachmentBinding[];
  readonly containerTargetById: ContainerKekTargetMap;
  readonly documentManifestHashesByDocumentId: ReadonlyMap<string, string>;
  readonly linkRowsByManifestHash: ReadonlyMap<string, DocumentLinkRows>;
}): BlobContentKeyTarget[] {
  return input.activeBindings.flatMap((binding) => {
    const documentManifestHash = input.documentManifestHashesByDocumentId.get(
      binding.documentId,
    );
    if (!documentManifestHash) {
      throw new BlobKekTargetError(
        "Blob KEK target is missing a linked document head",
        409,
      );
    }
    return deriveTargetsForBinding({
      binding,
      containerTargetById: input.containerTargetById,
      documentLinkRows:
        input.linkRowsByManifestHash.get(documentManifestHash) ?? [],
    });
  });
}

/**
 * Mutations prefetch after locking blobs in the same transaction. Read-only
 * listings may share a request-local prefetch with the same historical policy.
 */
export async function resolveCurrentBlobKekTargets(
  blobId: string,
  executor: DatabaseSession,
  allowHistoricalParentEpochs = false,
  prefetch?: BlobKekTargetPrefetch,
  options?: ResolveBlobKekTargetsOptions,
): Promise<ResolvedBlobKekTargets> {
  const usablePrefetch =
    prefetch?.allowHistoricalParentEpochs === allowHistoricalParentEpochs &&
    prefetch.strictDocumentId === options?.strictDocumentId &&
    prefetch.strictBindingId === options?.strictBindingId
      ? prefetch
      : undefined;
  const activeBindings = usablePrefetch
    ? (usablePrefetch.bindingsByBlobId.get(blobId) ?? [])
    : await listActiveAttachmentBindings([blobId], executor);
  if (activeBindings.length === 0) {
    throw new BlobKekTargetError("Blob has no active attachment bindings", 404);
  }
  const targetState = await loadBatchedBlobKekTargetState({
    activeBindings,
    executor,
    allowHistoricalParentEpochs,
    options,
    prefetch: usablePrefetch,
  });
  const sortedTargets = sortBlobTargets(
    deriveTargetsForBindings({ activeBindings, ...targetState }),
  );
  const blobKeyTargetHash =
    await computeBlobContentKeyTargetHash(sortedTargets);
  const documentManifestHashes = uniqueSortedStrings(
    targetState.documentManifestHashes,
  );
  const linkedContainerManifestHashes = uniqueSortedStrings(
    sortedTargets.map((target) => target.containerManifestHash),
  );
  const linkedContainerKeyEpochIds = uniqueSortedStrings(
    sortedTargets.map((target) => target.containerKeyEpochId),
  );
  const activeBindingIds = activeBindings.map((binding) => binding.bindingId);
  return {
    blobId,
    containerPaths: targetState.containerPaths,
    organizationId: targetState.organizationId,
    activeBindingIds,
    documentManifestHashes,
    linkedContainerManifestHashes,
    linkedContainerKeyEpochIds,
    targets: sortedTargets,
    blobKeyTargetHash,
    blobAccessManifestHash: await computeBlobAccessManifestHash({
      version: 1,
      blobId,
      organizationId: targetState.organizationId,
      activeBindingIds,
      documentManifestHashes,
      linkedContainerManifestHashes,
      linkedContainerKeyEpochIds,
      blobKeyTargetHash,
    }),
  };
}
