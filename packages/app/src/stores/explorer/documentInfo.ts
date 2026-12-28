import type {
  DocumentAttributionRangesInput,
  DocumentAttributionRangesPage,
  DocumentInfo,
  EngineClient,
  EngineClientCommandResult,
  StoredDocumentKind,
} from "@tearleads/client-sdk";

type DocumentInfoAttachment = DocumentInfo["attachments"][number];
type DocumentInfoLocalDetails = DocumentInfo["local"];
type EngineSyncState = Extract<
  EngineClientCommandResult,
  { kind: "documentSyncState" }
>["state"];

import {
  buildVerifiedDocumentInfoRemoteDetails,
  listEngineDocumentFinalVoidUpdateIds,
  loadEngineDocumentSummary,
  parseSyncRefusalCode,
  runEngineReadDocumentAccess,
} from "@tearleads/client-sdk/engine-workflows";
import { useCallback, useEffect, useMemo, useState } from "react";
import { listEngineBlobInfo } from "../../providers/engine/engineThumbnails";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import {
  type RuntimeSnapshot,
  useTearleads,
} from "../../providers/sdk/TearleadsProvider";
import { useExplorerDocumentLinks } from "./documentRuntime";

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

const NO_SECURITY_VALUES = {
  accessEpoch: null,
  lastCommitLsn: null,
  peerPreemptionCount: 0,
};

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

export async function loadEngineLocalDocumentInfo(
  engineClient: EngineClient,
  localId: string,
): Promise<{
  readonly attachments: DocumentInfoAttachment[];
  readonly contentSnapshot: string | null;
  readonly local: DocumentInfoLocalDetails;
}> {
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

export function documentInfoRefreshKey(
  events: readonly unknown[],
  documentId: string | null | undefined,
  documentUpdatedAt: string | null | undefined = null,
  syncCompletionRevision = 0,
): string {
  if (!documentId) {
    return "";
  }

  const eventKey = latestDocumentEventKey(events, documentId);
  let baseKey = documentUpdatedAt ?? "";
  if (eventKey !== null) {
    baseKey = documentUpdatedAt
      ? `${documentUpdatedAt}\u0000${eventKey}`
      : eventKey;
  }
  return syncCompletionRevision > 0
    ? `${baseKey}\u0000sync:${syncCompletionRevision}`
    : baseKey;
}

/** Key of the newest update or mutation event for the document, if any. */
function latestDocumentEventKey(
  events: readonly unknown[],
  documentId: string,
): string | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!event || typeof event !== "object") {
      continue;
    }
    const eventType = Reflect.get(event, "type");
    if (
      Reflect.get(event, "documentId") === documentId &&
      (eventType === "document_update_created" ||
        eventType === "document_mutation_created")
    ) {
      const eventId = Reflect.get(event, "id");
      return typeof eventId === "string" ? eventId : String(index);
    }
  }
  return null;
}

interface SyncCompletionStore {
  getSnapshot: () => { readonly syncing: boolean };
  subscribe: (listener: () => void) => () => void;
}

export function subscribeDocumentSyncCompletions(
  store: SyncCompletionStore,
  onComplete: () => void,
): () => void {
  let wasSyncing = store.getSnapshot().syncing;
  return store.subscribe(() => {
    const syncing = store.getSnapshot().syncing;
    if (wasSyncing && !syncing) {
      onComplete();
    }
    wasSyncing = syncing;
  });
}

function useDocumentSyncCompletionRevision(input: {
  documentContainerId: string | null | undefined;
  documentId: string | null | undefined;
  documentKind: StoredDocumentKind | undefined;
  documentLocalId: string | null | undefined;
}): number {
  const [revision, setRevision] = useState(0);
  const documentLinks = useExplorerDocumentLinks();
  const store = useMemo(() => {
    if (!input.documentContainerId || !input.documentLocalId) {
      return null;
    }
    return documentLinks.openDocument({
      containerId: input.documentContainerId,
      createIfMissing: false,
      documentId: input.documentId,
      initialDocumentKind: input.documentKind,
      localId: input.documentLocalId,
    });
  }, [
    documentLinks,
    input.documentContainerId,
    input.documentId,
    input.documentKind,
    input.documentLocalId,
  ]);

  useEffect(() => {
    if (!store) {
      return;
    }
    return subscribeDocumentSyncCompletions(store, () => {
      setRevision((current) => current + 1);
    });
  }, [store]);
  return revision;
}

async function hydrateEngineDocumentBlame(
  engineClient: EngineClient,
  localId: string,
  info: DocumentInfo,
): Promise<DocumentInfo> {
  const remoteInfo = info.remoteInfo;
  if (
    remoteInfo?.attributionStatus !== "available" ||
    remoteInfo.blameRanges !== null
  ) {
    return info;
  }
  const blameRes = await engineClient
    .dispatch({
      method: "inspectDocumentBlame",
      params: {
        attributionSegments: remoteInfo.attributionSegments,
        localId,
      },
    })
    .catch(() => null);
  if (blameRes?.kind !== "documentBlame") {
    return info;
  }
  const { blame } = blameRes.result;
  const textBlame = blame.textBlame;
  return {
    ...info,
    remoteInfo: {
      ...remoteInfo,
      blameRanges: textBlame
        ? textBlame.ranges.map((range) => ({
            authorityKind: range.authorityKind === "direct" ? "direct" : null,
            endIndex: range.endIndex,
            startIndex: range.startIndex,
            text: range.text,
            writerKeyFingerprint: range.writerKeyFingerprint,
            writerUserId: range.writerUserId,
          }))
        : null,
      characterBlame: textBlame
        ? {
            totalCharacterCount: textBlame.totalCharacterCount,
            unattributedCharacterCount: textBlame.unattributedCharacterCount,
            writers: textBlame.writers.map((writer) => ({
              characterCount: writer.characterCount,
              writerKeyFingerprint: writer.writerKeyFingerprint,
              writerUserId: writer.writerUserId,
            })),
          }
        : null,
      fieldBlame:
        blame.fieldBlame.length > 0
          ? blame.fieldBlame.map((entry) => ({
              fieldKey: entry.fieldKey,
              writerKeyFingerprint: entry.writerKeyFingerprint,
              writerUserId: entry.writerUserId,
            }))
          : null,
    },
  };
}

function emptyDocumentInfo(localId: string): DocumentInfo {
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

export function useExplorerDocumentInfoLoader(input: {
  readonly appData: Pick<RuntimeSnapshot, "auth" | "state">;
  readonly documentContainerId?: string | null | undefined;
  readonly documentId?: string | null | undefined;
  readonly documentKind?: StoredDocumentKind | undefined;
  readonly documentLocalId?: string | null | undefined;
  readonly documentUpdatedAt?: string | null | undefined;
}): (localId: string) => Promise<DocumentInfo> {
  const {
    appData,
    documentContainerId,
    documentId,
    documentKind,
    documentLocalId,
    documentUpdatedAt,
  } = input;
  const { containerContents } = useTearleads();
  const engineClient = useIdentityEngineClient();
  const isAuthenticated = appData.auth.isAuthenticated;
  const online = appData.state.online;
  const syncCompletionRevision = useDocumentSyncCompletionRevision({
    documentContainerId,
    documentId,
    documentKind,
    documentLocalId,
  });
  const refreshKey = documentInfoRefreshKey(
    appData.state.events,
    documentId,
    documentUpdatedAt,
    syncCompletionRevision,
  );

  return useCallback(
    async (localId: string) => {
      // The key deliberately participates in callback identity so the mounted
      // Info panel refreshes for this document's events, not every runtime event.
      void refreshKey;
      const remoteInfoMode = isAuthenticated && online ? "if-synced" : "never";
      if (!engineClient) {
        return emptyDocumentInfo(localId);
      }
      const localDocumentInfo = await loadEngineLocalDocumentInfo(
        engineClient,
        localId,
      );
      const remoteDocumentId = localDocumentInfo.local.documentId;
      if (remoteInfoMode === "never" || !remoteDocumentId) {
        return {
          attachments: localDocumentInfo.attachments,
          local: localDocumentInfo.local,
          remoteInfo: null,
        };
      }
      const [access, attribution] = await Promise.all([
        runEngineReadDocumentAccess(engineClient, remoteDocumentId),
        containerContents
          .loadDocumentEditAttribution(remoteDocumentId, refreshKey)
          .catch(() => null),
      ]);
      if (access.status === "unavailable") {
        throw new Error(
          "This document no longer exists, or you no longer have access to it.",
        );
      }
      const info: DocumentInfo = {
        attachments: localDocumentInfo.attachments,
        local: localDocumentInfo.local,
        remoteInfo: buildVerifiedDocumentInfoRemoteDetails({
          access,
          attribution,
        }),
      };
      return hydrateEngineDocumentBlame(engineClient, localId, info);
    },
    [containerContents, engineClient, isAuthenticated, online, refreshKey],
  );
}

export type ExplorerDocumentAttributionRangesLoader = (
  input: DocumentAttributionRangesInput,
) => Promise<DocumentAttributionRangesPage>;

export function useExplorerDocumentAttributionRangesLoader(): ExplorerDocumentAttributionRangesLoader {
  const { containerContents } = useTearleads();

  return useCallback(
    (input: DocumentAttributionRangesInput) =>
      containerContents.loadDocumentAttributionRanges(input),
    [containerContents],
  );
}
