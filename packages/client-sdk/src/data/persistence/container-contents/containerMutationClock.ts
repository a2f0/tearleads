import { and, eq, or } from "drizzle-orm";
import {
  containers,
  inLocalIntentLane,
  LOCAL_INTENT_LANES,
  localIntents,
} from "../../sqlite/schema";
import type { ClientSQLiteTransactionScope } from "../../sqlite/sqlitePersistenceRuntime";
import { hasQueuedDocumentUpdates } from "../documents/records/documentPendingUpdatePersistence";
import type { ContainerContentsPersistence } from "./containerContentsPersistenceTypes";
import type { ContainerRecord } from "./containerPersistence";
import { CONTAINER_METADATA_APP_KIND } from "./dormantContainerMetadata";

type CommitMetadataMutationInput = Parameters<
  ContainerContentsPersistence["commitMetadataMutation"]
>[1];

function hasPendingContainerMetadataUpdates(
  tx: ClientSQLiteTransactionScope,
  containerId: string,
): Promise<boolean> {
  return hasQueuedDocumentUpdates(tx, {
    appKind: CONTAINER_METADATA_APP_KIND,
    localId: containerId,
  });
}

async function hasPendingContainerStructuralIntent(
  tx: ClientSQLiteTransactionScope,
  containerId: string,
): Promise<boolean> {
  // A pending create or any surviving (unsynced) move of this container.
  const structural = await tx
    .select({ id: localIntents.id })
    .from(localIntents)
    .where(
      and(
        eq(localIntents.subjectId, containerId),
        or(
          and(
            inLocalIntentLane(LOCAL_INTENT_LANES.containerCreate),
            eq(localIntents.syncStatus, "pending"),
          ),
          inLocalIntentLane(LOCAL_INTENT_LANES.containerMove),
        ),
      ),
    )
    .limit(1);
  return structural.length > 0;
}

/**
 * Resolves `local_updated_at` for a server-acknowledged container response
 * (share, create settlement, move settlement, or remote hydration).
 *
 * A server acknowledgement is not a local edit: stamping client wall clock
 * after the round trip would leave `local_updated_at > server_updated_at` with
 * no real queued work, stranding a phantom pending write. When live local work
 * still exists inside the transaction, any newer durable edit clock survives;
 * otherwise the acknowledged server timestamp becomes the container's clock.
 */
function resolveServerAcknowledgedLocalUpdatedAt(input: {
  currentLocalUpdatedAt: string | null | undefined;
  hasPendingWork: boolean;
  requestedLocalUpdatedAt: string;
  serverUpdatedAt: string | null;
}): string {
  const {
    currentLocalUpdatedAt,
    hasPendingWork,
    requestedLocalUpdatedAt,
    serverUpdatedAt,
  } = input;
  if (!serverUpdatedAt) {
    return currentLocalUpdatedAt ?? requestedLocalUpdatedAt;
  }
  if (
    hasPendingWork &&
    currentLocalUpdatedAt != null &&
    currentLocalUpdatedAt > serverUpdatedAt
  ) {
    return currentLocalUpdatedAt;
  }
  return serverUpdatedAt;
}

async function resolveServerAcknowledgementWriteClock(input: {
  currentContainer: ContainerRecord;
  hasPendingUpdates: () => Promise<boolean>;
  hasStructuralIntent: () => Promise<boolean>;
  requestedLocalUpdatedAt: string;
  serverTimestampUpdatedAt: string | null | undefined;
}): Promise<string> {
  const serverUpdatedAt =
    input.serverTimestampUpdatedAt ??
    input.currentContainer.serverUpdatedAt ??
    null;
  const currentLocalUpdatedAt = input.currentContainer.localUpdatedAt;
  if (
    serverUpdatedAt !== null &&
    (currentLocalUpdatedAt == null || currentLocalUpdatedAt <= serverUpdatedAt)
  ) {
    return serverUpdatedAt;
  }
  const hasPendingWork =
    (await input.hasStructuralIntent()) || (await input.hasPendingUpdates());
  return resolveServerAcknowledgedLocalUpdatedAt({
    currentLocalUpdatedAt,
    hasPendingWork,
    requestedLocalUpdatedAt: input.requestedLocalUpdatedAt,
    serverUpdatedAt,
  });
}

/**
 * Prepares the container record and `local_updated_at` inside the CAS commit
 * transaction, after pending updates and settled structural intents have been
 * applied so the clock reflects the container's remaining durable work.
 */
export async function prepareContainerMutationWrite(input: {
  currentContainer: ContainerRecord;
  mutation: CommitMetadataMutationInput;
  tx: ClientSQLiteTransactionScope;
}): Promise<{ container: ContainerRecord; localUpdatedAt: string }> {
  const { currentContainer, mutation, tx } = input;
  const requestedLocalUpdatedAt =
    mutation.saveOptions?.localUpdatedAt ??
    mutation.saveOptions?.updatedAt ??
    new Date().toISOString();
  // Nothing below writes local intents or pending updates, so one read each
  // answers every check in this transaction.
  let pendingStructuralIntent: boolean | undefined;
  const hasStructuralIntent = async () => {
    pendingStructuralIntent ??= await hasPendingContainerStructuralIntent(
      tx,
      mutation.container.id,
    );
    return pendingStructuralIntent;
  };
  let pendingMetadataUpdates: boolean | undefined;
  const hasPendingUpdates = async () => {
    pendingMetadataUpdates ??= await hasPendingContainerMetadataUpdates(
      tx,
      mutation.container.id,
    );
    return pendingMetadataUpdates;
  };

  const preserveDurableStructure =
    mutation.preserveDurableStructureWhenPending === true &&
    (await hasStructuralIntent());
  const container = preserveDurableStructure
    ? { ...mutation.container, parentId: currentContainer.parentId }
    : mutation.container;
  const queuesLocalIntent =
    mutation.saveOptions?.createIntent !== undefined ||
    mutation.saveOptions?.moveIntent !== undefined;

  if (
    mutation.saveOptions?.serverTimestamps !== undefined &&
    !queuesLocalIntent &&
    !mutation.pendingUpdate
  ) {
    return {
      container,
      localUpdatedAt: await resolveServerAcknowledgementWriteClock({
        currentContainer,
        hasPendingUpdates,
        hasStructuralIntent,
        requestedLocalUpdatedAt,
        serverTimestampUpdatedAt:
          mutation.saveOptions.serverTimestamps.updatedAt,
      }),
    };
  }

  // Syncing metadata is not a local edit. Preserve the durable edit clock,
  // including an edit another pane made while this request was in flight.
  const localUpdatedAt =
    preserveDurableStructure || mutation.settleAcceptedPendingOnConflict
      ? (currentContainer.localUpdatedAt ?? requestedLocalUpdatedAt)
      : requestedLocalUpdatedAt;
  const didSettleOutgoing =
    mutation.acceptedPendingUpdateIds.length > 0 &&
    !queuesLocalIntent &&
    !(await hasPendingUpdates()) &&
    !(await hasStructuralIntent());
  // Only container responses establish the server's structural clock. A
  // metadata acknowledgement supplies no such timestamp; marking it with our
  // wall clock would make later valid listings appear stale forever.
  return {
    container,
    localUpdatedAt: didSettleOutgoing
      ? (currentContainer.serverUpdatedAt ?? localUpdatedAt)
      : localUpdatedAt,
  };
}

async function clampContainerClockIfClean(
  tx: ClientSQLiteTransactionScope,
  row: {
    id: string;
    localUpdatedAt?: string | null | undefined;
    serverUpdatedAt?: string | null | undefined;
  },
): Promise<string | null> {
  const { id, localUpdatedAt, serverUpdatedAt } = row;
  if (
    !serverUpdatedAt ||
    !localUpdatedAt ||
    localUpdatedAt <= serverUpdatedAt
  ) {
    return null;
  }
  if (
    (await hasPendingContainerMetadataUpdates(tx, id)) ||
    (await hasPendingContainerStructuralIntent(tx, id))
  ) {
    return null;
  }
  await tx
    .update(containers)
    .set({ localUpdatedAt: serverUpdatedAt })
    .where(eq(containers.id, id))
    .run();
  return serverUpdatedAt;
}

/**
 * When a conflict, adoption, or move-abandon path settles the container's last
 * queued work without writing a full container row, clamp `local_updated_at`
 * back to the server clock so no phantom pending write survives.
 */
export async function clampSettledContainerLocalUpdatedAt(
  tx: ClientSQLiteTransactionScope,
  container: ContainerRecord,
): Promise<ContainerRecord> {
  const clamped = await clampContainerClockIfClean(tx, container);
  return clamped === null
    ? container
    : { ...container, localUpdatedAt: clamped };
}

export async function clampSettledContainerLocalUpdatedAtById(
  tx: ClientSQLiteTransactionScope,
  containerId: string,
): Promise<void> {
  const [row] = await tx
    .select({
      localUpdatedAt: containers.localUpdatedAt,
      serverUpdatedAt: containers.serverUpdatedAt,
    })
    .from(containers)
    .where(eq(containers.id, containerId))
    .limit(1);
  if (!row) return;
  await clampContainerClockIfClean(tx, {
    id: containerId,
    localUpdatedAt: row.localUpdatedAt,
    serverUpdatedAt: row.serverUpdatedAt,
  });
}
