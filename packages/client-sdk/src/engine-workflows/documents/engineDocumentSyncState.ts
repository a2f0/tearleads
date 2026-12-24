import type { ContainerDocumentQueries } from "../../client";
import {
  classifySyncRefusalCode,
  type SyncRefusalCode,
} from "../../data/sync/syncAttention";
import type { EngineClient } from "../../engine";
import {
  type ContainerDocumentObjectSyncState,
  createContainerDocumentObjectSyncState,
  syncedContainerDocumentObjectSyncState,
} from "../../workflows/container-contents/syncState";
import {
  findRefusedDocumentMove,
  leadingRefusalCode,
  mapEngineHeldPlace,
  parseSyncRefusalCode,
  type RefusedDocumentMove,
} from "./engineDocumentQueryMappers";
import { returnContainerIdOfMove } from "./engineMoveFields";

type LoadDocumentSummary = (
  client: EngineClient,
  localId: string,
) => Promise<{
  readonly containerId: string | null;
  readonly documentId: string | null;
} | null>;

interface StoredRefusal {
  readonly lastError: string | null;
  readonly refusalCode: SyncRefusalCode | null;
}

export function storedRefusal(
  code: string | null | undefined,
  lastError?: string | null,
): StoredRefusal {
  return {
    lastError: lastError ?? null,
    refusalCode: parseSyncRefusalCode(code),
  };
}

/**
 * The refusal that is shown, with the error of that same reason. An error that
 * belongs to another reason is left out.
 */
export function leadingRefusal(
  ...refusals: ReadonlyArray<StoredRefusal>
): StoredRefusal {
  const refusalCode = leadingRefusalCode(
    ...refusals.map((refusal) => refusal.refusalCode),
  );
  const named = refusals.find(
    (refusal) =>
      refusal.refusalCode === refusalCode && refusal.lastError !== null,
  );
  return { lastError: named?.lastError ?? null, refusalCode };
}

async function loadRefusedMoveState(
  client: EngineClient,
  localId: string,
  refused: RefusedDocumentMove | null,
  loadSummary: LoadDocumentSummary,
): Promise<Pick<ContainerDocumentObjectSyncState, "refusedMove">> {
  if (!refused) return {};
  const shown = await loadSummary(client, localId);
  const returnContainerId = returnContainerIdOfMove(
    refused.intent,
    shown?.containerId ?? null,
  );
  return { refusedMove: { returnContainerId } };
}

async function loadEmptyQueueDocumentSyncState(
  client: EngineClient,
  localId: string,
  orphanedDocumentIds: ReadonlyArray<string>,
  loadSummary: LoadDocumentSummary,
): Promise<ContainerDocumentObjectSyncState> {
  if (orphanedDocumentIds.includes(localId)) {
    const readError = await client
      .dispatch({ localId, method: "readDocument" })
      .then(
        () => null,
        (error: unknown) =>
          error instanceof Error ? error.message : String(error),
      );
    if (readError?.includes("document_remotely_purged")) {
      return {
        category: classifySyncRefusalCode("remotely_purged"),
        lastError: "Document was terminally purged on the server",
        pendingAttachmentBytes: 0,
        pendingAttachmentCount: 0,
        pendingUpdateCount: 0,
        refusalCode: "remotely_purged" as const,
        status: "blocked" as const,
      };
    }
  }
  // Nothing is queued while an import holds its document back for the file.
  const summary = await loadSummary(client, localId);
  return createContainerDocumentObjectSyncState({
    localOnly: summary !== null && !summary.documentId,
  });
}

export async function loadEngineDocumentSyncState(
  client: EngineClient,
  localId: string,
  loadSummary: LoadDocumentSummary,
): Promise<ContainerDocumentObjectSyncState> {
  const pending = await client.dispatch({ method: "listPendingWrites" });
  if (pending.kind !== "pendingWrites") {
    return syncedContainerDocumentObjectSyncState;
  }
  const update = pending.result.queuedUpdates.find(
    (entry) => entry.localId === localId,
  );
  const attachments = pending.result.pendingAttachments.filter(
    (entry) => entry.localId === localId,
  );
  const refused = findRefusedDocumentMove(pending.result.localIntents, localId);
  const rawHeldPlace = (pending.result.heldPlaces ?? []).find(
    (entry) => entry.appKind === "documents" && entry.localId === localId,
  );
  const heldPlace = rawHeldPlace ? mapEngineHeldPlace(rawHeldPlace) : undefined;
  if (
    !update &&
    attachments.length === 0 &&
    refused === null &&
    heldPlace === undefined
  ) {
    return loadEmptyQueueDocumentSyncState(
      client,
      localId,
      pending.result.orphanedDocumentIds,
      loadSummary,
    );
  }
  const { lastError, refusalCode } = leadingRefusal(
    storedRefusal(heldPlace !== undefined ? "folder_place_changed" : null),
    storedRefusal(update?.syncFailureCode, update?.syncFailureMessage),
    storedRefusal(attachments[0]?.syncFailureCode),
    storedRefusal(refused?.code, refused?.intent.lastError),
  );
  return {
    category:
      refusalCode !== null ? classifySyncRefusalCode(refusalCode) : null,
    ...(heldPlace !== undefined ? { heldPlace } : {}),
    lastError,
    pendingAttachmentBytes: attachments.reduce(
      (sum, att) => sum + att.byteLength,
      0,
    ),
    pendingAttachmentCount: attachments.length,
    pendingUpdateCount: update?.updateCount ?? 0,
    refusalCode,
    ...(await loadRefusedMoveState(client, localId, refused, loadSummary)),
    status: refusalCode !== null ? ("blocked" as const) : ("pending" as const),
  };
}

export async function confirmEngineHeldPlace(
  client: EngineClient,
  input: Parameters<ContainerDocumentQueries["confirmHeldPlace"]>[0],
): Promise<boolean> {
  const appKind =
    input.objectKind === "container"
      ? "container-metadata"
      : input.objectKind === "document"
        ? "documents"
        : null;
  if (appKind === null) return false;
  const response = await client.dispatch({
    input: {
      appKind,
      heldPath: input.heldPath,
      localId: input.localId,
    },
    method: "confirmHeldPlace",
  });
  if (response.kind !== "heldPlaceConfirmed" || !response.result.confirmed) {
    return false;
  }
  void client
    .dispatch({ method: "syncNow", resetBackoff: true })
    .catch(() => undefined);
  return true;
}
