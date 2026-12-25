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
type PendingWrites = Extract<
  EngineClientCommandResult,
  { kind: "pendingWrites" }
>["result"];

import {
  listEngineDocumentFinalVoidUpdateIds,
  loadEngineDocumentSummary,
  parseSyncRefusalCode,
} from "@tearleads/client-sdk/engine-workflows";
import { useCallback, useEffect, useMemo, useState } from "react";
import { listEngineBlobInfo } from "../../providers/engine/engineThumbnails";
import { subscribeEngineDocumentListChanges } from "../../providers/engine/useEngineSlice";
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

/** What waits of a document's text, and when and why it was last refused. */
function describeQueuedText(
  update: PendingWrites["queuedUpdates"][number] | null,
  attachments: PendingWrites["pendingAttachments"],
) {
  return {
    pendingUpdateCount: update?.updateCount ?? 0,
    syncFailureAttemptedAt: update?.syncFailureAttemptedAt ?? null,
    syncFailureCode: parseSyncRefusalCode(
      update?.syncFailureCode ?? attachments[0]?.syncFailureCode,
    ),
    syncFailureMessage: update?.syncFailureMessage ?? null,
  };
}

const NO_SECURITY_VALUES = {
  accessEpoch: null,
  lastCommitLsn: null,
  peerPreemptionCount: 0,
};

export async function loadEngineLocalDocumentInfo(
  engineClient: EngineClient,
  localId: string,
): Promise<{
  readonly attachments: DocumentInfoAttachment[];
  readonly contentSnapshot: string | null;
  readonly local: DocumentInfoLocalDetails;
}> {
  const [summary, pendingRes, blobInfo] = await Promise.all([
    loadEngineDocumentSummary(engineClient, localId),
    engineClient.dispatch({ method: "listPendingWrites" }),
    listEngineBlobInfo(engineClient, { limit: 999 }),
  ]);
  const voidUpdateIds = summary?.documentId
    ? await listEngineDocumentFinalVoidUpdateIds(
        engineClient,
        summary.documentId,
      )
    : [];
  const pendingWrites =
    pendingRes.kind === "pendingWrites" ? pendingRes.result : null;
  const pendingUpdate =
    pendingWrites?.queuedUpdates.find((entry) => entry.localId === localId) ??
    null;
  const pendingAttachments =
    pendingWrites?.pendingAttachments.filter(
      (entry) => entry.localId === localId,
    ) ?? [];
  const attachments = collectLocalDocumentAttachments(blobInfo, localId);
  const pendingAttachmentByteLength = pendingAttachments.reduce(
    (sum, att) => sum + att.byteLength,
    0,
  );
  const queuedText = describeQueuedText(pendingUpdate, pendingAttachments);
  const hasDocumentId = Boolean(summary?.documentId);
  const local: DocumentInfoLocalDetails = {
    ...(summary?.security ?? NO_SECURITY_VALUES),
    accessStateHash: summary?.accessStateHash ?? null,
    ...(summary?.avatar ? { avatar: summary.avatar } : {}),
    containerId: summary?.containerId ?? null,
    documentId: summary?.documentId ?? null,
    documentKind: summary?.documentKind ?? null,
    icon: summary?.icon ?? null,
    localId,
    pendingAttachmentByteLength,
    pendingAttachmentCount: pendingAttachments.length,
    ...queuedText,
    syncStatus: resolveDocumentLocalSyncStatus({
      hasDocumentId,
      hasPendingWork:
        queuedText.pendingUpdateCount > 0 || pendingAttachments.length > 0,
      hasSyncFailure: queuedText.syncFailureCode !== null,
    }),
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

function useEngineDocumentChangeRevision(
  engineClient: EngineClient | null,
): number {
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!engineClient) {
      return undefined;
    }
    return subscribeEngineDocumentListChanges(engineClient, () => {
      setRevision((current) => current + 1);
    });
  }, [engineClient]);

  return revision;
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
  const documentChangeRevision = useEngineDocumentChangeRevision(engineClient);
  const refreshKey = documentInfoRefreshKey(
    appData.state.events,
    documentId,
    documentUpdatedAt,
    syncCompletionRevision,
  );

  return useCallback(
    async (localId: string) => {
      // The keys deliberately participate in callback identity so the mounted
      // Info panel refreshes on this document's events and hydrated attachments.
      void refreshKey;
      void documentChangeRevision;
      const remoteInfoMode = isAuthenticated && online ? "if-synced" : "never";
      if (!engineClient) {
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
      const localDocumentInfo = await loadEngineLocalDocumentInfo(
        engineClient,
        localId,
      );
      const info = await containerContents.loadDocumentInfo({
        attributionRequestKey: refreshKey,
        localDocumentInfo,
        localId,
        remoteInfoMode,
      });
      return hydrateEngineDocumentBlame(engineClient, localId, info);
    },
    [
      containerContents,
      documentChangeRevision,
      engineClient,
      isAuthenticated,
      online,
      refreshKey,
    ],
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
