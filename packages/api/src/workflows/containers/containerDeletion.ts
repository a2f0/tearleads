import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import {
  containerSyncTombstones,
  containers,
} from "@tearleads/api-shared/schema";
import type { VerifiedContainerAccessManifest } from "@tearleads/crypto";
import type { ContainerDeleteResponse } from "@tearleads/validators/response";
import { and, eq, sql } from "drizzle-orm";
import { lockAccessManifestHeadsForUpdate } from "../../access/read/accessManifestStore";
import {
  containerHasCurrentDocumentLink,
  hasCurrentDocumentLink,
} from "../../access/read/currentDocumentLinks";
import { uniqueSortedStrings } from "../../utils/array";
import { uuidValue } from "../../utils/postgresSql";
import { assertOrganizationCanSync } from "../billing/organizationSyncEligibility";
import { lockDocumentLifecycleInTransaction } from "../documents/mutations/documentLifecycleLock";
import { teardownContainerMetadataDocument } from "../documents/mutations/purgeDocument";
import {
  appendOrganizationReadModelChangeInTransaction,
  lockOrganizationReadModelHeadForUpdateInTransaction,
} from "../organizations/readmodel/readModelChanges";
import { enqueueContainerDeletePurgeProofLeaves } from "../transparency/activeLog";
import type { CanonicalTransparencyLeaf } from "../transparency/leafTypes";
import { userIdsByContainerPath } from "./containerPathUsers";

type DeleteContainerStatus = 400 | 403 | 404 | 409;

export class DeleteContainerError extends Error {
  constructor(
    message: string,
    readonly status: DeleteContainerStatus,
  ) {
    super(message);
    this.name = "DeleteContainerError";
  }
}

interface StoredContainerRow {
  readonly systemSlot: string | null;
  readonly depth: number;
  readonly id: string;
  readonly organizationId: string;
  readonly parentId: string | null;
}

async function loadContainerForDelete(input: {
  readonly containerId: string;
  readonly executor: DatabaseTransaction;
}): Promise<StoredContainerRow> {
  const [container] = await input.executor
    .select({
      systemSlot: containers.systemSlot,
      depth: containers.depth,
      id: containers.id,
      organizationId: containers.organizationId,
      parentId: containers.parentId,
    })
    .from(containers)
    .where(eq(containers.id, input.containerId))
    .limit(1);

  if (!container) {
    throw new DeleteContainerError("Container not found", 404);
  }
  if (container.parentId === null) {
    throw new DeleteContainerError("Root container cannot be deleted", 400);
  }
  if (container.systemSlot !== null) {
    throw new DeleteContainerError("System container cannot be deleted", 400);
  }

  return container;
}

async function persistDeletedContainerTombstones(input: {
  readonly container: StoredContainerRow;
  readonly executor: DatabaseTransaction;
  readonly rootDiscoveryUserIds: ReadonlySet<string>;
  readonly updatedAt: Date;
  readonly userIds: readonly string[];
}): Promise<void> {
  const userIds = uniqueSortedStrings(input.userIds);
  if (userIds.length === 0) {
    return;
  }

  const rowUpdates = {
    depth: input.container.depth,
    organizationId: input.container.organizationId,
    parentId: input.container.parentId,
    reason: "deleted" as const,
    updatedAt: input.updatedAt,
  };

  await input.executor
    .insert(containerSyncTombstones)
    .values(
      userIds.map((userId) => ({
        ...rowUpdates,
        containerId: input.container.id,
        rootDiscoveryVisible: input.rootDiscoveryUserIds.has(userId),
        userId,
      })),
    )
    .onConflictDoUpdate({
      target: [
        containerSyncTombstones.userId,
        containerSyncTombstones.containerId,
      ],
      set: {
        ...rowUpdates,
        rootDiscoveryVisible: sql`${containerSyncTombstones.rootDiscoveryVisible} or excluded.root_discovery_visible`,
      },
    });
}

async function deleteLeafContainerRow(input: {
  readonly containerId: string;
  readonly executor: DatabaseTransaction;
  readonly metadataDocumentId: string;
}): Promise<void> {
  // A container's OWN metadata document is always linked to it, so it must be
  // excluded from the "no linked documents" guard — otherwise no folder could
  // ever be deleted. The guard still blocks deletion when any OTHER (user)
  // document is linked, or the container has children. The metadata document is
  // torn down separately once the container row is gone.
  const [deleted] = await input.executor
    .delete(containers)
    .where(
      and(
        eq(containers.id, input.containerId),
        sql`not exists (
          select 1
          from ${containers} child
          where child.parent_id = ${uuidValue(input.containerId)}
        )`,
        sql`not ${containerHasCurrentDocumentLink({
          containerId: uuidValue(input.containerId),
          exceptDocumentId: uuidValue(input.metadataDocumentId),
        })}`,
      ),
    )
    .returning({ id: containers.id });

  if (deleted) {
    return;
  }

  const [child] = await input.executor
    .select({ id: containers.id })
    .from(containers)
    .where(eq(containers.parentId, input.containerId))
    .limit(1);

  if (child) {
    throw new DeleteContainerError("Container has child containers", 409);
  }

  if (
    await hasCurrentDocumentLink({
      containerId: input.containerId,
      exceptDocumentId: input.metadataDocumentId,
      executor: input.executor,
    })
  ) {
    throw new DeleteContainerError("Container has linked documents", 409);
  }

  throw new DeleteContainerError("Container not found", 404);
}

async function lockMetadataDeletion(
  executor: DatabaseTransaction,
  documentId: string,
): Promise<void> {
  // The stable lifecycle lock survives metadata-head deletion, so a create
  // cannot race the permanent metadata-ID reservation becoming retired.
  await lockDocumentLifecycleInTransaction(executor, documentId);
  // The full order is container head -> lifecycle -> document head -> row.
  // A concurrent sync write holds the document head FOR UPDATE and later
  // updates the linked container row; locking the container row first (via its
  // delete) and the head second would wait on that sync while it waits on the
  // row — a deadlock. Head-then-row here matches the sync path's order.
  await lockAccessManifestHeadsForUpdate("document", [documentId], executor);
}

export interface DeleteContainerOutcome {
  /** Root to deleted container's parent (non-empty because roots cannot delete). */
  readonly ancestorIds: readonly string[];
  readonly parentId: string;
  readonly response: ContainerDeleteResponse;
  /** Purge-proof leaves enqueued before metadata doc rows are torn down. */
  readonly transparencyLeaves: readonly CanonicalTransparencyLeaf[];
}

function buildDeleteContainerOutcome(input: {
  readonly containerId: string;
  readonly parentId: string | null;
  readonly transparencyLeaves: readonly CanonicalTransparencyLeaf[];
  readonly updatedAt: Date;
  readonly verifiedPath: readonly {
    readonly state: { readonly containerId: string };
  }[];
}): DeleteContainerOutcome {
  if (input.parentId === null) {
    throw new DeleteContainerError("Root container cannot be deleted", 400);
  }
  return {
    ancestorIds: input.verifiedPath
      .slice(0, -1)
      .map((manifest) => manifest.state.containerId),
    parentId: input.parentId,
    response: {
      containerId: input.containerId,
      deletedAt: input.updatedAt.toISOString(),
    },
    transparencyLeaves: input.transparencyLeaves,
  };
}

/**
 * Takes the locks a deletion needs. The caller then reads the path again: a
 * concurrent revocation cannot pass the organization's lock, and document
 * creates and links hold the container's head FOR SHARE. The order is
 * container, document, row.
 */
export async function lockContainerDeletion(
  executor: DatabaseTransaction,
  { containerId, organizationId }: VerifiedContainerAccessManifest["state"],
): Promise<void> {
  const headLocked = await lockOrganizationReadModelHeadForUpdateInTransaction(
    executor,
    organizationId,
  );
  if (!headLocked) {
    throw new Error("Organization read-model cursor head is missing");
  }
  await lockAccessManifestHeadsForUpdate("container", [containerId], executor);
}

/**
 * Deletes the last container of `verifiedPath`, which the caller read under
 * the locks of `lockContainerDeletion` and found the user an admin of.
 */
export async function commitContainerDeletion(input: {
  readonly eventHash: string;
  readonly executor: DatabaseTransaction;
  readonly storeEvent: () => Promise<void>;
  readonly userId: string;
  readonly verifiedPath: readonly VerifiedContainerAccessManifest[];
}): Promise<DeleteContainerOutcome> {
  const { eventHash, executor, storeEvent, userId, verifiedPath } = input;
  const target = verifiedPath.at(-1);
  if (!target) {
    throw new DeleteContainerError("Container not found", 404);
  }
  const { containerId, directGrants, metadataDocumentId, organizationId } =
    target.state;
  const container = await loadContainerForDelete({ containerId, executor });
  if (container.organizationId !== organizationId) {
    throw new DeleteContainerError("Container organization mismatch", 409);
  }
  const updatedAt = new Date();
  const visibleUserIds = await userIdsByContainerPath({
    executor,
    path: verifiedPath,
  });
  await assertOrganizationCanSync(executor, organizationId, userId);
  await persistDeletedContainerTombstones({
    container,
    executor,
    rootDiscoveryUserIds: new Set(
      visibleUserIds.userIdsByContainerId.get(containerId) ?? [],
    ),
    updatedAt,
    userIds: [...visibleUserIds.allUserIds, userId],
  });
  await lockMetadataDeletion(executor, metadataDocumentId);
  // deleteLeafContainerRow throws on a non-empty container (child or other
  // linked document), so the event and teardown below only run once the
  // container is genuinely gone; any failure rolls the transaction back.
  await deleteLeafContainerRow({ containerId, executor, metadataDocumentId });
  await storeEvent();
  const transparencyLeaves = await enqueueContainerDeletePurgeProofLeaves(
    executor,
    {
      containerId,
      containerManifestHash: target.manifestHash,
      eventHash,
      metadataDocumentId,
      organizationId,
    },
  );
  await teardownContainerMetadataDocument({
    containerId,
    documentId: metadataDocumentId,
    executor,
  });
  // Only a leaf is deleted, and the grants listing
  // (organizations/containerGrants.ts) shows it only while its current
  // manifest grants directly; deleting an unlisted leaf changes no listed row.
  if (directGrants.length > 0) {
    await appendOrganizationReadModelChangeInTransaction(executor, {
      organizationId,
      lanes: ["grants"],
    });
  }
  return buildDeleteContainerOutcome({
    containerId,
    parentId: container.parentId,
    transparencyLeaves,
    updatedAt,
    verifiedPath,
  });
}
