import {
  type DocumentHistoryVerification,
  DocumentRawHistoryUnavailableError,
  type EngineClient,
  type Tearleads,
} from "@tearleads/client-sdk";
import {
  type AsyncLoadableDocumentHistory,
  EngineRemoteWorkflowError,
  ensureAuthenticatedEngineSyncSession,
  loadEngineDocumentSummary,
  openEngineDocumentHistoryFromSnapshot,
  parseEngineDocumentHistoryVerifiedRanges,
  parseEngineHistoryVersion,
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
  const localVersion = parseEngineHistoryVersion(
    readRecordField(data, "localVersion"),
  );
  const ranges = parseEngineDocumentHistoryVerifiedRanges(
    readRecordField(data, "ranges"),
  );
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
