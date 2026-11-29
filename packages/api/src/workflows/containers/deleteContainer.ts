import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import {
  containerSyncTombstones,
  containers,
} from "@tearleads/api-shared/schema";
import type { ContainerDeleteResponse } from "@tearleads/validators/response";
import { and, eq, sql } from "drizzle-orm";
import { lockAccessManifestHeadsForUpdate } from "../../access/read/accessManifestStore";
import {
  containerHasCurrentDocumentLink,
  hasCurrentDocumentLink,
} from "../../access/read/currentDocumentLinks";
import { uniqueSortedStrings } from "../../utils/array";
import { isCanonicalLowercaseUuid, uuidValue } from "../../utils/postgresSql";
import { assertOrganizationCanSync } from "../billing/organizationSyncEligibility";
import { lockDocumentLifecycleInTransaction } from "../documents/mutations/documentLifecycleLock";
import { teardownContainerMetadataDocument } from "../documents/mutations/purgeDocument";
import {
  appendOrganizationReadModelChangeInTransaction,
  lockOrganizationReadModelHeadForUpdateInTransaction,
} from "../organizations/readModelChanges";
import { userIdsByContainerPath } from "./containerPathUsers";
import {
  ContainerWriterProjectionError,
  createContainerWriterProjectionContext,
  resolveContainerAccessProjection,
} from "./writerProjection";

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

function toDeleteContainerError(
  error: ContainerWriterProjectionError,
): DeleteContainerError {
  return new DeleteContainerError(error.message, error.status);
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

async function resolveDeleteAccess(input: {
  readonly containerId: string;
  readonly executor: DatabaseTransaction;
  readonly userId: string;
}) {
  const context = createContainerWriterProjectionContext(input.executor);
  try {
    return await resolveContainerAccessProjection({
      ...input,
      context,
      minimumAccessLevel: "admin",
    });
  } catch (error) {
    if (error instanceof ContainerWriterProjectionError) {
      throw toDeleteContainerError(error);
    }
    throw error;
  }
}

export interface DeleteContainerOutcome {
  /** Root to deleted container's parent (non-empty because roots cannot delete). */
  readonly ancestorIds: readonly string[];
  readonly parentId: string;
  readonly response: ContainerDeleteResponse;
}

async function deleteContainerWithExecutor(input: {
  readonly containerId: string;
  readonly requiredAncestorId?: string | undefined;
  readonly executor: DatabaseTransaction;
  readonly userId: string;
}): Promise<DeleteContainerOutcome> {
  const initialAccess = await resolveDeleteAccess(input);
  const initialTargetManifest = initialAccess.verifiedPath.at(-1);
  if (!initialTargetManifest) {
    throw new DeleteContainerError("Container not found", 404);
  }
  const organizationId = initialTargetManifest.state.organizationId;
  const headLocked = await lockOrganizationReadModelHeadForUpdateInTransaction(
    input.executor,
    organizationId,
  );
  if (!headLocked) {
    throw new Error("Organization read-model cursor head is missing");
  }

  // Document creates and link mutations hold these heads FOR SHARE. Lock
  // before rechecking access/emptiness, in container -> document -> row order.
  await lockAccessManifestHeadsForUpdate(
    "container",
    [input.containerId],
    input.executor,
  );

  // Rebuild the writer projection after serializing the organization so a
  // concurrent revocation cannot race the delete authorization.
  const access = await resolveDeleteAccess(input);
  const targetManifest = access.verifiedPath.at(-1);
  if (!targetManifest) {
    throw new DeleteContainerError("Container not found", 404);
  }
  if (targetManifest.state.organizationId !== organizationId) {
    throw new DeleteContainerError("Container organization mismatch", 409);
  }

  if (
    input.requiredAncestorId !== undefined &&
    !access.verifiedPath.some(
      (head) => head.state.containerId === input.requiredAncestorId,
    )
  ) {
    throw new DeleteContainerError(
      "Container moved outside the requested purge subtree",
      409,
    );
  }
  const container = await loadContainerForDelete(input);
  if (container.organizationId !== organizationId) {
    throw new DeleteContainerError("Container organization mismatch", 409);
  }
  const updatedAt = new Date();
  const visibleUserIds = await userIdsByContainerPath({
    executor: input.executor,
    path: access.verifiedPath,
  });
  await assertOrganizationCanSync(input.executor, organizationId, input.userId);
  const rootDiscoveryUserIds = new Set(
    visibleUserIds.userIdsByContainerId.get(targetManifest.state.containerId) ??
      [],
  );

  await persistDeletedContainerTombstones({
    container,
    executor: input.executor,
    rootDiscoveryUserIds,
    updatedAt,
    userIds: [...visibleUserIds.allUserIds, input.userId],
  });
  await lockMetadataDeletion(
    input.executor,
    targetManifest.state.metadataDocumentId,
  );
  // deleteLeafContainerRow throws on a non-empty container (child or other
  // linked document), so the teardown below only runs once the container is
  // genuinely gone; the whole delete is one transaction, so a thrown 409 rolls
  // back cleanly. There is no FK from the metadata document's rows to the
  // container, so deleting the container row first is referentially safe.
  await deleteLeafContainerRow({
    containerId: input.containerId,
    executor: input.executor,
    metadataDocumentId: targetManifest.state.metadataDocumentId,
  });
  await teardownContainerMetadataDocument({
    containerId: input.containerId,
    documentId: targetManifest.state.metadataDocumentId,
    executor: input.executor,
  });
  // Only a leaf is deleted, and the grants listing
  // (organizations/containerGrants.ts) shows it only while its current
  // manifest grants directly; deleting an unlisted leaf changes no listed row.
  if (targetManifest.state.directGrants.length > 0) {
    await appendOrganizationReadModelChangeInTransaction(input.executor, {
      organizationId,
      lanes: ["grants"],
    });
  }

  return buildDeleteContainerOutcome({
    containerId: input.containerId,
    parentId: container.parentId,
    updatedAt,
    verifiedPath: access.verifiedPath,
  });
}

function buildDeleteContainerOutcome(input: {
  readonly containerId: string;
  readonly parentId: string | null;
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
  };
}

export async function deleteContainer(
  db: ApiDatabase,
  input: {
    readonly containerId: string;
    readonly requiredAncestorId?: string | undefined;
    readonly userId: string;
  },
): Promise<DeleteContainerOutcome> {
  if (!isCanonicalLowercaseUuid(input.containerId)) {
    throw new DeleteContainerError("Invalid containerId", 400);
  }
  if (
    input.requiredAncestorId !== undefined &&
    !isCanonicalLowercaseUuid(input.requiredAncestorId)
  ) {
    throw new DeleteContainerError("Invalid requiredAncestorId", 400);
  }
  return db.transaction((tx) =>
    deleteContainerWithExecutor({
      ...input,
      executor: tx,
    }),
  );
}
