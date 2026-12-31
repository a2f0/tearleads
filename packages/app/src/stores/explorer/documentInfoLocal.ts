import type {
  DocumentAttributionAuthorityKind,
  DocumentInfo,
  DocumentInfoAttributionDetails,
  EngineClient,
  EngineClientCommandResult,
} from "@tearleads/client-sdk";
import {
  listEngineDocumentFinalVoidUpdateIds,
  loadEngineDocumentSummary,
  parseSyncRefusalCode,
} from "@tearleads/client-sdk/engine-workflows";
import { useCallback } from "react";
import { listEngineBlobInfo } from "../../providers/engine/thumbnails/engineThumbnails";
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
    ...(ref.binderDeviceId !== undefined
      ? { binderDeviceId: ref.binderDeviceId }
      : {}),
    ...(ref.binderDeviceLabel !== undefined
      ? { binderDeviceLabel: ref.binderDeviceLabel }
      : {}),
    ...(ref.binderKeyFingerprint !== undefined
      ? { binderKeyFingerprint: ref.binderKeyFingerprint }
      : {}),
    ...(ref.binderSignedAt !== undefined
      ? { binderSignedAt: ref.binderSignedAt }
      : {}),
    ...(ref.binderUserId !== undefined
      ? { binderUserId: ref.binderUserId }
      : {}),
    ...(ref.bindingId !== undefined ? { bindingId: ref.bindingId } : {}),
    blobId: ref.blobId,
    byteLength: ref.byteLength,
    createdAt: null,
    localId,
    mimeType: ref.mimeType,
    name: ref.name,
    ...(ref.previousBindingId !== undefined
      ? { previousBindingId: ref.previousBindingId }
      : {}),
    slotId: ref.slotId,
    storageKey: ref.storageKey,
    updatedAt: ref.updatedAt,
    ...(ref.uploaderDeviceId !== undefined
      ? { uploaderDeviceId: ref.uploaderDeviceId }
      : {}),
    ...(ref.uploaderDeviceLabel !== undefined
      ? { uploaderDeviceLabel: ref.uploaderDeviceLabel }
      : {}),
    ...(ref.uploaderKeyFingerprint !== undefined
      ? { uploaderKeyFingerprint: ref.uploaderKeyFingerprint }
      : {}),
    ...(ref.uploaderSignedAt !== undefined
      ? { uploaderSignedAt: ref.uploaderSignedAt }
      : {}),
    ...(ref.uploaderUserId !== undefined
      ? { uploaderUserId: ref.uploaderUserId }
      : {}),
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
  readonly attribution: DocumentInfoAttributionDetails | null;
  readonly contentSnapshot: string | null;
  readonly local: DocumentInfoLocalDetails;
}

function normalizeBlameAuthorityKind(
  value: string | null,
): DocumentAttributionAuthorityKind | null {
  if (
    value === "authored" ||
    value === "relayed" ||
    value === "direct" ||
    value === "local_uncommitted"
  ) {
    return value;
  }
  return null;
}

async function loadEngineDocumentAttributionDetails(
  engineClient: EngineClient,
  localId: string,
): Promise<DocumentInfoAttributionDetails | null> {
  const [attrRes, blameRes] = await Promise.all([
    engineClient
      .dispatch({ method: "listDocumentAttribution", params: { localId } })
      .catch(() => null),
    engineClient
      .dispatch({ method: "inspectDocumentBlame", params: { localId } })
      .catch(() => null),
  ]);
  if (attrRes?.kind !== "documentAttribution") {
    return null;
  }
  const blame =
    blameRes?.kind === "documentBlame" ? blameRes.result.blame : null;
  const textBlame = blame?.textBlame ?? null;
  return {
    attachmentEvents: [...(attrRes.result.attachmentEvents ?? [])],
    blameRanges: textBlame
      ? textBlame.ranges.map((range) => ({
          authorityKind: normalizeBlameAuthorityKind(range.authorityKind),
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
    contributors: attrRes.result.contributors.map((contributor) => ({
      opCount: contributor.opCount,
      writerKeyFingerprint: contributor.writerKeyFingerprint,
      writerUserId: contributor.writerUserId,
    })),
    fieldBlame:
      blame && blame.fieldBlame.length > 0
        ? blame.fieldBlame.map((entry) => ({
            fieldKey: entry.fieldKey,
            writerKeyFingerprint: entry.writerKeyFingerprint,
            writerUserId: entry.writerUserId,
          }))
        : null,
    linkEvents: [...(attrRes.result.linkEvents ?? [])],
    rowBlame:
      blame && blame.rowBlame.length > 0
        ? blame.rowBlame.map((row) => ({
            createdBy: row.createdBy
              ? {
                  writerKeyFingerprint: row.createdBy.writerKeyFingerprint,
                  writerUserId: row.createdBy.writerUserId,
                }
              : null,
            fieldBlame: row.fieldBlame.map((cell) => ({
              fieldKey: cell.fieldKey,
              writerKeyFingerprint: cell.writerKeyFingerprint,
              writerUserId: cell.writerUserId,
            })),
            rowId: row.rowId,
            updatedBy: row.updatedBy
              ? {
                  writerKeyFingerprint: row.updatedBy.writerKeyFingerprint,
                  writerUserId: row.updatedBy.writerUserId,
                }
              : null,
          }))
        : null,
    spans: [...attrRes.result.spans],
  };
}

export async function loadEngineLocalDocumentInfo(
  engineClient: EngineClient,
  localId: string,
): Promise<LocalEngineDocumentInfo> {
  const [summary, syncStateRes, blobInfo, attribution] = await Promise.all([
    loadEngineDocumentSummary(engineClient, localId),
    engineClient.dispatch({ localId, method: "loadDocumentSyncState" }),
    listEngineBlobInfo(engineClient, { limit: 999 }),
    loadEngineDocumentAttributionDetails(engineClient, localId),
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
  return { attachments, attribution, contentSnapshot: null, local };
}

export function emptyDocumentInfo(localId: string): DocumentInfo {
  return {
    attachments: [],
    attribution: null,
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
    attribution: localDocumentInfo.attribution,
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
