import type {
  DocumentInfo,
  EngineClient,
  EngineClientCommandResult,
} from "@tearleads/client-sdk";
import {
  listEngineDocumentFinalVoidUpdateIds,
  loadEngineDocumentSummary,
  parseSyncRefusalCode,
} from "@tearleads/client-sdk/engine-workflows";
import { useCallback } from "react";
import { listEngineBlobInfo } from "../../providers/engine/engineThumbnails";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";

type DocumentInfoAttachment = DocumentInfo["attachments"][number];
type DocumentInfoLocalDetails = DocumentInfo["local"];
type EngineSyncState = Extract<
  EngineClientCommandResult,
  { kind: "documentSyncState" }
>["state"];

const NO_SECURITY_VALUES = {
  accessEpoch: null,
  lastCommitLsn: null,
  peerPreemptionCount: 0,
};

function mapBlobReferenceToAttachment(
  localId: string,
  ref: Awaited<
    ReturnType<typeof listEngineBlobInfo>
  >["rows"][number]["references"][number],
): DocumentInfoAttachment {
  if (ref.attachmentKind === "pending") {
    return {
      attachmentKind: "pending",
      blobId: null,
      byteLength: ref.byteLength,
      createdAt: ref.createdAt,
      localId,
      mimeType: ref.mimeType,
      name: ref.name,
      slotId: ref.slotId,
      storageKey: ref.storageKey,
      updatedAt: null,
    };
  }
  return {
    attachmentKind: "local",
    blobId: ref.blobId,
    byteLength: ref.byteLength,
    createdAt: null,
    localId,
    mimeType: ref.mimeType,
    name: ref.name,
    slotId: ref.slotId,
    storageKey: ref.storageKey,
    updatedAt: ref.updatedAt,
  };
}

function collectLocalDocumentAttachments(
  blobInfo: Awaited<ReturnType<typeof listEngineBlobInfo>>,
  localId: string,
): DocumentInfoAttachment[] {
  const attachments: DocumentInfoAttachment[] = [];
  for (const row of blobInfo.rows) {
    for (const ref of row.references) {
      if (ref.localId === localId) {
        attachments.push(mapBlobReferenceToAttachment(localId, ref));
      }
    }
  }
  return attachments;
}

function resolveDocumentLocalSyncStatus(input: {
  readonly hasDocumentId: boolean;
  readonly hasPendingWork: boolean;
  readonly hasSyncFailure: boolean;
}): DocumentInfoLocalDetails["syncStatus"] {
  if (!input.hasDocumentId) return "local-only";
  if (input.hasSyncFailure) return "blocked";
  return input.hasPendingWork ? "pending" : "synced";
}

function describeDocumentSyncState(
  syncState: EngineSyncState | null,
  hasDocumentId: boolean,
) {
  const pendingAttachmentByteLength = syncState?.pendingAttachmentBytes ?? 0;
  const pendingAttachmentCount = syncState?.pendingAttachmentCount ?? 0;
  const pendingUpdateCount = syncState?.pendingUpdateCount ?? 0;
  const syncFailureCode = parseSyncRefusalCode(syncState?.refusalCode);
  return {
    pendingAttachmentByteLength,
    pendingAttachmentCount,
    pendingUpdateCount,
    syncFailureAttemptedAt: syncState?.syncFailureAttemptedAt ?? null,
    syncFailureCode,
    syncFailureMessage: syncState?.lastError ?? null,
    syncStatus: resolveDocumentLocalSyncStatus({
      hasDocumentId,
      hasPendingWork: pendingUpdateCount > 0 || pendingAttachmentCount > 0,
      hasSyncFailure: syncFailureCode !== null,
    }),
  };
}

export interface LocalEngineDocumentInfo {
  readonly attachments: DocumentInfoAttachment[];
  readonly contentSnapshot: string | null;
  readonly local: DocumentInfoLocalDetails;
}

export async function loadEngineLocalDocumentInfo(
  engineClient: EngineClient,
  localId: string,
): Promise<LocalEngineDocumentInfo> {
  const [summary, syncStateRes, blobInfo] = await Promise.all([
    loadEngineDocumentSummary(engineClient, localId),
    engineClient.dispatch({ localId, method: "loadDocumentSyncState" }),
    listEngineBlobInfo(engineClient, { limit: 999 }),
  ]);
  const voidUpdateIds = summary?.documentId
    ? await listEngineDocumentFinalVoidUpdateIds(
        engineClient,
        summary.documentId,
      )
    : [];
  const syncState =
    syncStateRes.kind === "documentSyncState" ? syncStateRes.state : null;
  const attachments = collectLocalDocumentAttachments(blobInfo, localId);
  const local: DocumentInfoLocalDetails = {
    ...(summary?.security ?? NO_SECURITY_VALUES),
    accessStateHash: summary?.accessStateHash ?? null,
    ...(summary?.avatar ? { avatar: summary.avatar } : {}),
    containerId: summary?.containerId ?? null,
    documentId: summary?.documentId ?? null,
    documentKind: summary?.documentKind ?? null,
    icon: summary?.icon ?? null,
    localId,
    ...describeDocumentSyncState(syncState, Boolean(summary?.documentId)),
    title: summary?.title ?? null,
    updatedAt: summary?.updatedAt ?? null,
    voidUpdateCount: voidUpdateIds.length,
  };
  return { attachments, contentSnapshot: null, local };
}

export function emptyDocumentInfo(localId: string): DocumentInfo {
  return {
    attachments: [],
    local: {
      ...NO_SECURITY_VALUES,
      accessStateHash: null,
      containerId: null,
      documentId: null,
      documentKind: null,
      icon: null,
      localId,
      pendingAttachmentByteLength: 0,
      pendingAttachmentCount: 0,
      pendingUpdateCount: 0,
      syncFailureAttemptedAt: null,
      syncFailureCode: null,
      syncFailureMessage: null,
      syncStatus: "local-only",
      title: null,
      updatedAt: null,
      voidUpdateCount: 0,
    },
    remoteInfo: null,
  };
}

export function localOnlyDocumentInfo(
  localDocumentInfo: LocalEngineDocumentInfo,
): DocumentInfo {
  return {
    attachments: localDocumentInfo.attachments,
    local: localDocumentInfo.local,
    remoteInfo: null,
  };
}

/**
 * Loads only local SQLite document metadata and attachments, never sending
 * network requests or failing on paused organization sync or remote refusals.
 */
export function useExplorerLocalDocumentInfoLoader(): (
  localId: string,
) => Promise<DocumentInfo> {
  const engineClient = useIdentityEngineClient();
  return useCallback(
    async (localId: string) => {
      if (!engineClient) return emptyDocumentInfo(localId);
      return localOnlyDocumentInfo(
        await loadEngineLocalDocumentInfo(engineClient, localId),
      );
    },
    [engineClient],
  );
}
