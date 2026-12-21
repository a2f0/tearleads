import type { EngineFindDocumentSummaryOptions } from "@tearleads/core/engine-wasm";
import type { ContainerDocumentQueries } from "../../client";
import type { DocumentSummary } from "../../data/documents/documentSummary";
import { deriveStableDocumentId } from "../../data/documents/shared/stableDocumentId";
import {
  classifySyncRefusalCode,
  type LocalSyncNotice,
} from "../../data/sync/syncAttention";
import type { EngineClient } from "../../engine";
import type {
  RecoveryOrganizationQueryInput,
  RecoverySummary,
} from "../../workflows/container-contents/documentQueries/types";
import {
  type ContainerDocumentObjectSyncState,
  createContainerDocumentObjectSyncState,
  syncedContainerDocumentObjectSyncState,
} from "../../workflows/container-contents/syncState";
import {
  listEngineContainerDocumentSidebarWindow,
  listEngineContainerItemWindow,
} from "./engineContainerItemWindow";
import {
  findRefusedDocumentMove,
  leadingRefusalCode,
  mapEngineDocumentSummary,
  mapEngineLocalSyncNotice,
  mapEnginePendingDownload,
  mapEnginePendingWrites,
  mapEngineRecoveryFolder,
  parseSyncRefusalCode,
  type RefusedDocumentMove,
  returnContainerIdOfMove,
} from "./engineDocumentQueryMappers";

const EMPTY_STRING_LIST: ReadonlyArray<string> = [];
const EMPTY_RECOVERY_SUMMARY: RecoverySummary = {
  activeOrgItemCount: 0,
  detachedOrgItemCount: 0,
  noticeCount: 0,
  orphanedDocumentCount: 0,
  pendingFolderMoveCount: 0,
  retainedFolderCount: 0,
  totalCount: 0,
};

export { mapEngineDocumentSummary };

export async function loadEngineDocumentSummary(
  client: EngineClient,
  localId: string,
  options?: { readonly requireHydrated?: boolean },
): Promise<DocumentSummary | null> {
  const response = await client.dispatch({
    localId,
    method: "loadDocumentSummary",
    ...(options?.requireHydrated !== undefined
      ? { requireHydrated: options.requireHydrated }
      : {}),
  });
  if (response.kind !== "documentSummary" || !response.document) {
    return null;
  }
  return mapEngineDocumentSummary(response.document);
}

/** The local row of one remote document, of any kind. */
async function findEngineDocumentSummary(
  client: EngineClient,
  documentId: string,
  options?: EngineFindDocumentSummaryOptions,
): Promise<DocumentSummary | null> {
  const response = await client.dispatch({
    documentId,
    method: "findDocumentSummary",
    ...(options ? { options } : {}),
  });
  return response.kind === "documentSummary" && response.document
    ? mapEngineDocumentSummary(response.document)
    : null;
}

/**
 * The local row of a document that has a well-known local ID, such as an
 * organization's profile, or null while this device holds none. The device that
 * made the document holds it under `preferredLocalId`; every other device holds
 * it under its remote ID, as a folder listing brought it. Opening
 * `preferredLocalId` there would make a second row, whose first values can win
 * when the engine merges the two.
 *
 * `documentId` is the remote ID if the caller was told one. Without it, the
 * answer is the document that `preferredLocalId` stands for.
 */
export async function findEngineDocumentOwner(
  client: EngineClient,
  input: {
    readonly documentId: string | null;
    readonly preferredLocalId: string;
  },
): Promise<DocumentSummary | null> {
  const preferred = await loadEngineDocumentSummary(
    client,
    input.preferredLocalId,
  );
  const preferredDocumentId =
    preferred?.documentId ??
    (await deriveStableDocumentId(input.preferredLocalId));
  const documentId = input.documentId ?? preferredDocumentId;
  return preferred && preferredDocumentId === documentId
    ? preferred
    : findEngineDocumentSummary(client, documentId);
}

function buildAccessibleOrgSet(
  input: RecoveryOrganizationQueryInput,
): ReadonlySet<string> | null {
  if (input.accessibleOrganizationIds?.length) {
    return new Set(input.accessibleOrganizationIds);
  }
  return input.currentOrganizationId
    ? new Set([input.currentOrganizationId])
    : null;
}

export function countOrgScopedItems(
  organizationIds: ReadonlyArray<string | null>,
  accessibleSet: ReadonlySet<string> | null,
): { readonly active: number; readonly detached: number } {
  let active = 0;
  let detached = 0;
  for (const orgId of organizationIds) {
    if (accessibleSet && orgId && !accessibleSet.has(orgId)) {
      detached += 1;
    } else {
      active += 1;
    }
  }
  return { active, detached };
}

const UNSETTLED_MOVE_STATUSES = [
  "pending",
  "blocked",
  "denied",
  "unavailable",
] as const;

/**
 * The folders whose move still waits or was refused. Asks by lane, so that
 * other waiting changes do not use up what the engine lists for one question.
 */
async function listEngineFolderMoveIds(
  client: EngineClient,
): Promise<string[]> {
  const responses = await Promise.all(
    UNSETTLED_MOVE_STATUSES.map((status) =>
      client.dispatch({
        lane: "container.move",
        limit: 1_000,
        method: "listLocalIntents",
        status,
      }),
    ),
  );
  const folderIds = responses.flatMap((response) =>
    response.kind === "localIntents"
      ? response.intents.map((intent) => intent.subjectId)
      : [],
  );
  // A move refused between two questions is in both answers.
  return [...new Set(folderIds)];
}

export async function loadEngineRecoverySummary(
  client: EngineClient,
  input: RecoveryOrganizationQueryInput,
): Promise<RecoverySummary | null> {
  const [pendingRes, foldersRes, noticesRes, moveIds] = await Promise.all([
    client.dispatch({ method: "listPendingWrites" }),
    client.dispatch({
      ...(input.accessibleOrganizationIds
        ? { accessibleOrganizationIds: input.accessibleOrganizationIds }
        : {}),
      ...(input.currentOrganizationId
        ? { currentOrganizationId: input.currentOrganizationId }
        : {}),
      method: "listRecoveryFolders",
    }),
    client.dispatch({ method: "listLocalSyncNotices" }),
    listEngineFolderMoveIds(client),
  ]);
  if (
    pendingRes.kind !== "pendingWrites" ||
    foldersRes.kind !== "recoveryFolders"
  ) {
    return null;
  }
  const accessibleSet = buildAccessibleOrgSet(input);
  const notices =
    noticesRes.kind === "localSyncNotices" ? noticesRes.notices : [];
  const noticeCounts = countOrgScopedItems(
    notices.map((n) => n.organizationId),
    accessibleSet,
  );
  const folderCounts = countOrgScopedItems(
    foldersRes.recoveryFolders.map((f) => f.organizationId),
    accessibleSet,
  );
  const pendingFolderMoveCount = moveIds.length;
  const orphanedDocumentCount = pendingRes.result.orphanedDocumentCount;
  const retainedFolderCount = foldersRes.recoveryFolders.length;
  const noticeCount = noticeCounts.active + noticeCounts.detached;

  return {
    activeOrgItemCount:
      noticeCounts.active +
      folderCounts.active +
      orphanedDocumentCount +
      pendingFolderMoveCount,
    detachedOrgItemCount: noticeCounts.detached + folderCounts.detached,
    noticeCount,
    orphanedDocumentCount,
    pendingFolderMoveCount,
    retainedFolderCount,
    totalCount:
      noticeCount +
      orphanedDocumentCount +
      pendingFolderMoveCount +
      retainedFolderCount,
  };
}

async function loadRefusedMoveState(
  client: EngineClient,
  localId: string,
  refused: RefusedDocumentMove | null,
): Promise<Pick<ContainerDocumentObjectSyncState, "refusedMove">> {
  if (!refused) return {};
  const shown = await loadEngineDocumentSummary(client, localId);
  const returnContainerId = returnContainerIdOfMove(
    refused.intent,
    shown?.containerId ?? null,
  );
  return { refusedMove: { returnContainerId } };
}

async function loadEngineDocumentSyncState(
  client: EngineClient,
  localId: string,
) {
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
  if (!update && attachments.length === 0 && refused === null) {
    if (pending.result.orphanedDocumentIds.includes(localId)) {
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
    const summary = await loadEngineDocumentSummary(client, localId);
    return createContainerDocumentObjectSyncState({
      localOnly: summary !== null && !summary.documentId,
    });
  }
  const refusalCode = leadingRefusalCode(
    parseSyncRefusalCode(
      update?.syncFailureCode ?? attachments[0]?.syncFailureCode,
    ),
    refused?.code ?? null,
  );
  return {
    category:
      refusalCode !== null ? classifySyncRefusalCode(refusalCode) : null,
    lastError: update?.syncFailureMessage ?? refused?.intent.lastError ?? null,
    pendingAttachmentBytes: attachments.reduce(
      (sum, att) => sum + att.byteLength,
      0,
    ),
    pendingAttachmentCount: attachments.length,
    pendingUpdateCount: update?.updateCount ?? 0,
    refusalCode,
    ...(await loadRefusedMoveState(client, localId, refused)),
    status: refusalCode !== null ? ("blocked" as const) : ("pending" as const),
  };
}

/**
 * Syncs now, and has the engine send the item's refused folder move once more.
 * Refused moves of other items stay parked.
 */
async function retryEnginePendingWrite(
  client: EngineClient,
  input: Parameters<ContainerDocumentQueries["retryPendingWriteItem"]>[0],
): Promise<void> {
  await client
    .dispatch({ method: "syncNow", retryItemId: input.localId })
    .catch(() => undefined);
}

function createEngineRecoveryQueryMethods(
  client: EngineClient,
): Pick<
  ContainerDocumentQueries,
  | "discardRecoveryFolder"
  | "dismissLocalSyncNotice"
  | "getRecoverySummary"
  | "hasOrphanedDocuments"
  | "listLocalSyncNotices"
  | "listPendingDownloads"
  | "listPendingWrites"
  | "listRecoveryFolderMoveIds"
  | "listRecoveryFolders"
  | "retryPendingWriteItem"
> {
  return {
    async discardRecoveryFolder(input) {
      const response = await client.dispatch({
        containerId: input.containerId,
        expectedRevision: input.revision,
        method: "discardRecoveryFolder",
        organizationId: input.organizationId,
      });
      return response.kind === "recoveryFolderDiscarded"
        ? response.result.discarded
        : false;
    },
    async dismissLocalSyncNotice(id) {
      const response = await client.dispatch({
        method: "dismissLocalSyncNotice",
        noticeId: id,
      });
      return response.kind === "localSyncNoticeDismissed"
        ? response.result.dismissed
        : false;
    },
    async getRecoverySummary(input) {
      const summary = await loadEngineRecoverySummary(client, input);
      return summary ?? EMPTY_RECOVERY_SUMMARY;
    },
    async hasOrphanedDocuments() {
      const response = await client.dispatch({ method: "listPendingWrites" });
      return response.kind === "pendingWrites"
        ? response.result.orphanedDocumentCount > 0
        : false;
    },
    async listLocalSyncNotices() {
      const response = await client.dispatch({
        method: "listLocalSyncNotices",
      });
      if (response.kind !== "localSyncNotices") return [];
      return response.notices
        .map(mapEngineLocalSyncNotice)
        .filter((notice): notice is LocalSyncNotice => notice !== null);
    },
    async listPendingDownloads() {
      const response = await client.dispatch({
        method: "listPendingDownloads",
      });
      return response.kind === "pendingDownloads"
        ? response.items.map(mapEnginePendingDownload)
        : [];
    },
    async listPendingWrites() {
      const response = await client.dispatch({ method: "listPendingWrites" });
      return response.kind === "pendingWrites"
        ? mapEnginePendingWrites(response.result)
        : [];
    },
    listRecoveryFolderMoveIds: () => listEngineFolderMoveIds(client),
    async listRecoveryFolders(input) {
      const response = await client.dispatch({
        ...(input.accessibleOrganizationIds
          ? { accessibleOrganizationIds: input.accessibleOrganizationIds }
          : {}),
        ...(input.currentOrganizationId
          ? { currentOrganizationId: input.currentOrganizationId }
          : {}),
        method: "listRecoveryFolders",
      });
      return response.kind === "recoveryFolders"
        ? response.recoveryFolders.map(mapEngineRecoveryFolder)
        : [];
    },
    retryPendingWriteItem: (input) => retryEnginePendingWrite(client, input),
  };
}

export function createEngineDocumentQueries(
  client: EngineClient,
  fallback: ContainerDocumentQueries,
): ContainerDocumentQueries {
  return {
    ...fallback,
    ...createEngineRecoveryQueryMethods(client),
    listContainerDocumentSidebarWindow: (input) =>
      listEngineContainerDocumentSidebarWindow(client, input),
    listContainerItemWindow: (input) =>
      listEngineContainerItemWindow(client, input),
    async listLinkedContainerIdsByDocumentIds(documentIds) {
      const entries = await Promise.all(
        documentIds.map(async (id) => {
          const response = await client.dispatch({
            localId: id,
            method: "listDocumentContainerLinks",
          });
          return [
            id,
            response.kind === "documentContainerLinks"
              ? response.containerIds
              : EMPTY_STRING_LIST,
          ] as const;
        }),
      );
      return new Map(entries);
    },
    loadContainerDocumentWatermark: async () => null,
    loadContainerDocumentSummary(input) {
      return findEngineDocumentSummary(client, input.documentId, {
        containerId: input.containerId,
        requireHydrated: true,
      });
    },
    loadDocumentSummary: (localId, options) =>
      loadEngineDocumentSummary(client, localId, options),
    loadDocumentSyncState: (localId) =>
      loadEngineDocumentSyncState(client, localId),
    async loadOrphanedDocumentSummary(input) {
      const pending = await client.dispatch({ method: "listPendingWrites" });
      if (
        pending.kind !== "pendingWrites" ||
        !pending.result.orphanedDocumentIds.includes(input.localId)
      ) {
        return null;
      }
      return loadEngineDocumentSummary(client, input.localId, {
        ...(input.requireHydrated !== undefined
          ? { requireHydrated: input.requireHydrated }
          : {}),
      });
    },
  };
}

/**
 * Discards local-only queued edits for a synced document on the Rust engine:
 * verifies the document is still bound to `remoteId`, closes any open session
 * discarding unsaved edits, deletes the local copy, and requests sync so the
 * server copy re-hydrates cleanly.
 */
export async function discardEngineDocumentLocalState(
  client: EngineClient | null,
  localId: string,
  remoteId: string,
): Promise<boolean> {
  if (!client) return false;
  const summary = await loadEngineDocumentSummary(client, localId);
  if (!summary || summary.documentId !== remoteId) {
    return false;
  }
  await client
    .dispatch({ discardUnsaved: true, localId, method: "closeDocumentSession" })
    .catch(() => undefined);
  const deleted = await client.dispatch({
    force: true,
    localId,
    method: "deleteDocument",
    purgeBlobs: true,
  });
  if (deleted.kind !== "documentDeleted" || !deleted.result.deleted) {
    return false;
  }
  void client.dispatch({ method: "syncNow" }).catch(() => undefined);
  return true;
}
