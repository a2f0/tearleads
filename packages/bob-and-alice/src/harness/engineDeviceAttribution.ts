import type { ApiClient } from "@tearleads/api-client";
import {
  type DocumentHistoryVerification,
  type DocumentHistoryVerifiedRange,
  type DocumentHistoryVersion,
  type DocumentInfo,
  DocumentRawHistoryUnavailableError,
  type EngineClient,
  type Tearleads,
} from "@tearleads/client-sdk";
import {
  type AsyncLoadableDocumentHistory,
  EngineRemoteWorkflowError,
  ensureAuthenticatedEngineSyncSession,
  isPlainRecord,
  loadEngineDocumentSummary,
  openEngineDocumentHistoryFromSnapshot,
  parseSyncRefusalCode,
  readRecordField,
  runEngineRemoteContainerMutation,
} from "@tearleads/client-sdk/engine-workflows";
import type {
  DocumentEditAttributionRangeResponse,
  DocumentEditAttributionResponse,
  DocumentEditAttributionSegmentResponse,
} from "@tearleads/validators/response";
import type { EngineAuthFacadeDeps } from "./engineDeviceTypes";

const MAX_COMPACT_SEGMENTS = 2_000;
const RANGE_PAGE_LIMIT = 500;
const MAX_RANGES = 20_000;

type DocumentInfoAttachment = DocumentInfo["attachments"][number];
type DocumentInfoLocalDetails = DocumentInfo["local"];

export function readFinalVoidUpdateIds(
  deps: EngineAuthFacadeDeps,
  documentId: string,
): Set<string> {
  const voids = new Set<string>();
  let rows: unknown[];
  try {
    rows = deps.storage.db
      .query(
        'SELECT "update_id", "stage", "attempts" FROM "document_void_updates" WHERE "app_kind" = \'documents\' AND "document_id" = ?',
      )
      .all(documentId);
  } catch {
    return voids;
  }
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const updateId = Reflect.get(row, "update_id");
    const stage = Reflect.get(row, "stage");
    const attempts = Reflect.get(row, "attempts");
    if (typeof updateId !== "string") continue;
    if (
      stage === "loro_runtime" &&
      (typeof attempts !== "number" || attempts < 3)
    ) {
      continue;
    }
    voids.add(updateId);
  }
  return voids;
}

function appendCompactSegment(
  segments: DocumentEditAttributionSegmentResponse[],
  range: DocumentEditAttributionRangeResponse,
): boolean {
  const next: DocumentEditAttributionSegmentResponse = {
    authorityKind: range.authorityKind,
    endCounter: range.endCounter,
    peerId: range.peerId,
    startCounter: range.startCounter,
    writerKeyFingerprint: range.writerKeyFingerprint,
    writerUserId: range.writerUserId,
  };
  const prev = segments.at(-1);
  if (
    prev &&
    prev.endCounter === next.startCounter &&
    prev.peerId === next.peerId &&
    prev.writerUserId === next.writerUserId &&
    prev.writerKeyFingerprint === next.writerKeyFingerprint &&
    prev.authorityKind === next.authorityKind
  ) {
    prev.endCounter = next.endCounter;
    return true;
  }
  if (segments.length >= MAX_COMPACT_SEGMENTS) return false;
  segments.push(next);
  return true;
}

export async function loadVoidFilteredEditAttribution(
  deps: EngineAuthFacadeDeps,
  apiClient: ApiClient,
  documentId: string,
): Promise<DocumentEditAttributionResponse | null> {
  const voids = readFinalVoidUpdateIds(deps, documentId);
  if (voids.size === 0) {
    return apiClient.getDocumentEditAttribution(documentId);
  }
  const segments: DocumentEditAttributionSegmentResponse[] = [];
  let cursor: string | null = null;
  let revision: number | undefined;
  let read = 0;
  do {
    const page = await apiClient.listDocumentEditAttributionRanges(documentId, {
      cursor,
      expectedRevision: revision,
      limit: RANGE_PAGE_LIMIT,
    });
    if (!page || page.documentId !== documentId) return null;
    revision = page.attributionRevision;
    read += page.items.length;
    const kept = page.items.filter((range) => !voids.has(range.updateId));
    const complete = kept.every((range) =>
      appendCompactSegment(segments, range),
    );
    if (!complete || (page.hasMore && read >= MAX_RANGES)) {
      return {
        attributionRevision: revision,
        documentId,
        segments,
        truncated: true,
      };
    }
    cursor = page.nextCursor;
  } while (cursor !== null);
  return {
    attributionRevision: revision,
    documentId,
    segments,
    truncated: false,
  };
}

function collectLocalDocumentAttachments(
  blobRes: Awaited<ReturnType<EngineClient["dispatch"]>>,
  localId: string,
): DocumentInfoAttachment[] {
  if (blobRes.kind !== "blobInfoList") return [];
  const attachments: DocumentInfoAttachment[] = [];
  for (const row of blobRes.result.rows) {
    for (const ref of row.references) {
      if (ref.localId !== localId) continue;
      attachments.push(
        ref.attachmentKind === "pending"
          ? {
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
            }
          : {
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
            },
      );
    }
  }
  return attachments;
}

function resolveLocalSyncStatus(
  hasDocumentId: boolean,
  syncFailureCode: DocumentInfoLocalDetails["syncFailureCode"],
  pendingUpdateCount: number,
  pendingAttachmentCount: number,
): DocumentInfoLocalDetails["syncStatus"] {
  if (!hasDocumentId) return "local-only";
  if (syncFailureCode !== null) return "blocked";
  if (pendingUpdateCount > 0 || pendingAttachmentCount > 0) return "pending";
  return "synced";
}

export async function loadEngineLocalDocumentInfo(
  engine: EngineClient,
  localId: string,
  voidUpdateCount: number,
): Promise<{
  readonly attachments: DocumentInfoAttachment[];
  readonly contentSnapshot: string | null;
  readonly local: DocumentInfoLocalDetails;
}> {
  const [summary, pendingRes, blobRes] = await Promise.all([
    loadEngineDocumentSummary(engine, localId),
    engine.dispatch({ method: "listPendingWrites" }),
    engine.dispatch({ input: { limit: 999 }, method: "listBlobInfo" }),
  ]);
  const pendingWrites =
    pendingRes.kind === "pendingWrites" ? pendingRes.result : null;
  const pendingUpdate =
    pendingWrites?.queuedUpdates.find((entry) => entry.localId === localId) ??
    null;
  const pendingAttachments =
    pendingWrites?.pendingAttachments.filter(
      (entry) => entry.localId === localId,
    ) ?? [];
  const attachments = collectLocalDocumentAttachments(blobRes, localId);
  const pendingAttachmentByteLength = pendingAttachments.reduce(
    (sum, att) => sum + att.byteLength,
    0,
  );
  const pendingUpdateCount = pendingUpdate?.updateCount ?? 0;
  const syncFailureCode = parseSyncRefusalCode(pendingUpdate?.syncFailureCode);
  const hasDocumentId = Boolean(summary?.documentId);
  const syncStatus = resolveLocalSyncStatus(
    hasDocumentId,
    syncFailureCode,
    pendingUpdateCount,
    pendingAttachments.length,
  );
  return {
    attachments,
    contentSnapshot: null,
    local: {
      accessEpoch: null,
      accessStateHash: null,
      ...(summary?.avatar ? { avatar: summary.avatar } : {}),
      containerId: summary?.containerId ?? null,
      documentId: summary?.documentId ?? null,
      documentKind: summary?.documentKind ?? null,
      hasContentKeyBundle: hasDocumentId,
      hasDocumentKekTargets: hasDocumentId,
      hasDocumentManifestBundle: hasDocumentId,
      icon: summary?.icon ?? null,
      lastCommitLsn: null,
      localDocumentManifestHash: null,
      localId,
      peerPreemptionCount: 0,
      pendingAttachmentByteLength,
      pendingAttachmentCount: pendingAttachments.length,
      pendingUpdateCount,
      syncCategory: null,
      syncFailureAttemptedAt: null,
      syncFailureCode,
      syncFailureMessage: pendingUpdate?.syncFailureMessage ?? null,
      syncStatus,
      title: summary?.title ?? null,
      updatedAt: summary?.updatedAt ?? null,
      voidUpdateCount,
    },
  };
}

export async function hydrateEngineDocumentBlame(
  engine: EngineClient,
  localId: string,
  info: DocumentInfo,
): Promise<DocumentInfo> {
  const remoteInfo = info.remoteInfo;
  if (remoteInfo?.attributionStatus !== "available") {
    return info;
  }
  const blameRes = await engine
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

export async function preloadAllHistoryStops(
  history: AsyncLoadableDocumentHistory,
): Promise<AsyncLoadableDocumentHistory> {
  for (let idx = 0; idx < history.stops.length; idx += 1) {
    await history.ensureStopLoaded?.(idx);
  }
  return history;
}

function parseHistoryVersion(value: unknown): DocumentHistoryVersion | null {
  if (!Array.isArray(value)) return null;
  const entries: Array<{ readonly counter: number; readonly peerId: string }> =
    [];
  for (const item of value) {
    if (!isPlainRecord(item)) return null;
    const peerId = readRecordField(item, "peerId");
    const counter = readRecordField(item, "counter");
    if (typeof peerId !== "string" || typeof counter !== "number") return null;
    entries.push({ counter, peerId });
  }
  return entries;
}

function parseVerifiedRanges(
  value: unknown,
): ReadonlyArray<DocumentHistoryVerifiedRange> | null {
  if (!Array.isArray(value)) return null;
  const ranges: DocumentHistoryVerifiedRange[] = [];
  for (const item of value) {
    if (!isPlainRecord(item)) return null;
    const authorityKind = readRecordField(item, "authorityKind");
    const createdAt = readRecordField(item, "createdAt");
    const endCounter = readRecordField(item, "endCounter");
    const peerId = readRecordField(item, "peerId");
    const signedAt = readRecordField(item, "signedAt");
    const startCounter = readRecordField(item, "startCounter");
    const updateId = readRecordField(item, "updateId");
    const writerKeyFingerprint = readRecordField(item, "writerKeyFingerprint");
    const writerUserId = readRecordField(item, "writerUserId");
    if (
      authorityKind !== "direct" ||
      typeof createdAt !== "string" ||
      typeof endCounter !== "number" ||
      typeof peerId !== "string" ||
      typeof signedAt !== "string" ||
      typeof startCounter !== "number" ||
      typeof updateId !== "string" ||
      typeof writerKeyFingerprint !== "string" ||
      typeof writerUserId !== "string"
    ) {
      return null;
    }
    ranges.push({
      authorityKind,
      createdAt,
      endCounter,
      peerId,
      signedAt,
      startCounter,
      updateId,
      writerKeyFingerprint,
      writerUserId,
    });
  }
  return ranges;
}

function mapVerifyHistoryWorkflowError(
  error: unknown,
  signal?: AbortSignal,
): DocumentHistoryVerification {
  if (signal?.aborted) {
    return { reason: "interrupted", status: "unavailable" };
  }
  if (!(error instanceof EngineRemoteWorkflowError)) {
    throw error;
  }
  if (error.status === 401 || error.status === 403 || error.status === 404) {
    return { reason: "rejected", status: "unavailable" };
  }
  const msg = error.message.toLowerCase();
  if (msg.includes("content key") || msg.includes("dek")) {
    return {
      contentKeyEpoch: 0,
      error: new DocumentRawHistoryUnavailableError(0, error),
      reason: "epoch_key_unreachable",
      status: "unavailable",
    };
  }
  if (msg.includes("network") || msg.includes("offline")) {
    return { reason: "offline", status: "unavailable" };
  }
  return { reason: "unsettled", status: "unavailable" };
}

async function decodeVerifiedHistoryData(
  engine: EngineClient,
  localId: string,
  data: Readonly<Record<string, unknown>>,
): Promise<DocumentHistoryVerification> {
  const status = readRecordField(data, "status");
  if (status === "unavailable") {
    const reason = readRecordField(data, "reason");
    return {
      reason: reason === "not_synced" ? "not_synced" : "unsettled",
      status: "unavailable",
    };
  }
  const localVersion = parseHistoryVersion(
    readRecordField(data, "localVersion"),
  );
  const ranges = parseVerifiedRanges(readRecordField(data, "ranges"));
  const serverAhead = readRecordField(data, "serverAhead");
  const voidUpdateCount = readRecordField(data, "voidUpdateCount");
  if (
    !localVersion ||
    !ranges ||
    typeof serverAhead !== "boolean" ||
    typeof voidUpdateCount !== "number"
  ) {
    return { reason: "unsettled", status: "unavailable" };
  }
  const report = { localVersion, ranges, serverAhead, voidUpdateCount };
  if (status === "verified") return { ...report, status: "verified" };
  if (status !== "mismatch") {
    return { reason: "unsettled", status: "unavailable" };
  }
  const signedSnapshotBase64 = readRecordField(data, "signedSnapshotBase64");
  if (typeof signedSnapshotBase64 !== "string") {
    return { reason: "unsettled", status: "unavailable" };
  }
  const signed = await openEngineDocumentHistoryFromSnapshot(
    engine,
    localId,
    signedSnapshotBase64,
  );
  if (!signed) return { reason: "unsettled", status: "unavailable" };
  await preloadAllHistoryStops(signed);
  return { ...report, signed, status: "mismatch" };
}

export async function verifyHistoryViaEngine(
  engine: EngineClient,
  origin: string,
  tearleads: Tearleads,
  localId: string,
  signal?: AbortSignal,
): Promise<DocumentHistoryVerification | null> {
  const summary = await loadEngineDocumentSummary(engine, localId);
  if (!summary?.documentId) {
    return { reason: "not_synced", status: "unavailable" };
  }
  if (!tearleads.network.online) {
    return { reason: "offline", status: "unavailable" };
  }
  if (signal?.aborted) {
    return { reason: "interrupted", status: "unavailable" };
  }
  try {
    await ensureAuthenticatedEngineSyncSession(engine, origin, tearleads);
    const data = await runEngineRemoteContainerMutation(
      engine,
      {
        documentId: summary.documentId,
        localId,
        operation: "verifyDocumentHistory",
      },
      signal ? { signal } : undefined,
    );
    return decodeVerifiedHistoryData(engine, localId, data);
  } catch (error: unknown) {
    return mapVerifyHistoryWorkflowError(error, signal);
  }
}
