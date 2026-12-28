import {
  type DocumentHistoryVerification,
  type DocumentHistoryVerifiedRange,
  type DocumentHistoryVersion,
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
  readRecordField,
  runEngineRemoteContainerMutation,
} from "@tearleads/client-sdk/engine-workflows";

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
