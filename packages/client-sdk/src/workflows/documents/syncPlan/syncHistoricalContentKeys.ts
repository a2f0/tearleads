import type {
  DocumentContentKeyBundleResponse,
  DocumentSyncResponse,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import {
  type DocumentDekLogApi,
  openVerifiedDocumentKeyringEntries,
  recoverDocumentDekHistoryFromLog,
} from "../../../data/documents/shared/documentDek";
import { readWriteHeader } from "../../../data/documents/shared/readers";
import { assertDocumentSyncUpdateEncryptedRecord } from "../../../data/documents/shared/sync/documentSyncUpdateDecryption";
import {
  isDocumentSyncUpdateIsolationError,
  isolateDocumentSyncBatchError,
  isolateDocumentSyncUpdateError,
} from "../../../data/documents/shared/sync/documentSyncUpdateIsolation";
import {
  type DocumentWriterProjectionAuthorization,
  type ProjectionUserKeyResolver,
  verifyDocumentContentKeyBundleAuthorization,
} from "../../../data/keyingProjectionVerification";
import { isKeyingVerificationError } from "../../../data/shared/securityIncidents";

export interface HistoricalEpochUnwrapFailure {
  readonly contentKeyEpoch: number;
  readonly error: unknown;
  readonly updates: readonly DocumentSyncResponse["updates"][number][];
}

export function syncResponseContentKeyBundlesByEpoch(
  currentContentKeyBundle: DocumentContentKeyBundleResponse,
  response: DocumentSyncResponse,
): ReadonlyMap<number, DocumentContentKeyBundleResponse> {
  const byEpoch = new Map<number, DocumentContentKeyBundleResponse>();

  for (const bundle of [
    currentContentKeyBundle,
    ...response.contentKeyBundles,
  ]) {
    if (byEpoch.has(bundle.contentKeyEpoch)) {
      throw new Error("Document sync response repeats a content-key epoch");
    }
    byEpoch.set(bundle.contentKeyEpoch, bundle);
  }

  return byEpoch;
}

export function syncResponseUpdatesByContentKeyEpoch(
  response: DocumentSyncResponse,
): ReadonlyMap<number, readonly DocumentSyncResponse["updates"][number][]> {
  const updatesByEpoch = new Map<
    number,
    DocumentSyncResponse["updates"][number][]
  >();
  for (const update of response.updates) {
    let contentKeyEpoch: number;
    try {
      contentKeyEpoch = readWriteHeader(
        update.writeHeader,
        "Document sync response write header",
      ).contentKeyEpoch;
    } catch (error) {
      throw isolateDocumentSyncUpdateError({
        cause: error,
        responseUpdate: update,
        stage: "write_header",
        updateId: update.id,
      });
    }
    const epochUpdates = updatesByEpoch.get(contentKeyEpoch);
    if (epochUpdates) epochUpdates.push(update);
    else updatesByEpoch.set(contentKeyEpoch, [update]);
  }
  return updatesByEpoch;
}

export async function verifyHistoricalSyncContentKeyBundle(input: {
  readonly bundle: DocumentContentKeyBundleResponse;
  readonly resolveProjectionUserKey?: ProjectionUserKeyResolver | undefined;
  readonly trustedLocalProjection?: boolean | undefined;
  readonly writerAuthorization?:
    | DocumentWriterProjectionAuthorization
    | undefined;
}): Promise<void> {
  if (input.trustedLocalProjection === true) {
    return;
  }
  if (!input.writerAuthorization || !input.resolveProjectionUserKey) {
    throw new Error(
      "Historical document content-key bundle verification requires verified writer authorization",
    );
  }
  const headManifest =
    input.writerAuthorization.headManifest ??
    [...input.writerAuthorization.documentManifestByHash.values()].sort(
      (left, right) => right.state.epoch - left.state.epoch,
    )[0];
  if (!headManifest) {
    throw new Error(
      "Document writer authorization is missing its head manifest",
    );
  }
  await verifyDocumentContentKeyBundleAuthorization({
    bundle: input.bundle,
    containerPathByManifestHash:
      input.writerAuthorization.containerPathByManifestHash,
    documentManifestByHash: input.writerAuthorization.documentManifestByHash,
    headManifest,
    principalPolicies: input.writerAuthorization.principalPolicies,
    requireSealedKeyring: false,
    requireTargetsMatchOpening: true,
    resolveUserKey: input.resolveProjectionUserKey,
  });
}

/**
 * Fast O(1) historical DEK lookup: opens the current epoch's `sealedKeyring`
 * and populates every requested historical epoch whose entry matches the
 * verified historical bundle's `contentKeyCommitment`.
 */
export async function resolveHistoricalContentKeysFromCurrentKeyring(input: {
  readonly bundlesByEpoch: ReadonlyMap<
    number,
    DocumentContentKeyBundleResponse
  >;
  readonly contentKeysByEpoch: Map<number, Uint8Array>;
  readonly currentContentKey: Uint8Array;
  readonly currentContentKeyBundle: DocumentContentKeyBundleResponse;
  readonly documentId: string;
  readonly missingEpochs: readonly number[];
}): Promise<number[]> {
  if (
    input.currentContentKey.byteLength === 0 ||
    input.currentContentKeyBundle.contentKeyEpoch < 2 ||
    input.currentContentKeyBundle.sealedKeyring === null
  ) {
    return [...input.missingEpochs];
  }
  const fastEntries = await openVerifiedDocumentKeyringEntries({
    bundle: input.currentContentKeyBundle,
    currentContentKey: input.currentContentKey,
    documentId: input.documentId,
  });
  if (fastEntries === null) {
    return [...input.missingEpochs];
  }
  const fastByEpoch = new Map(
    fastEntries.map((entry) => [entry.contentKeyEpoch, entry]),
  );
  const remaining: number[] = [];
  for (const epoch of input.missingEpochs) {
    const entry = fastByEpoch.get(epoch);
    const bundle = input.bundlesByEpoch.get(epoch);
    if (
      entry &&
      bundle &&
      entry.contentKeyCommitment === bundle.contentKeyCommitment
    ) {
      input.contentKeysByEpoch.set(epoch, entry.keyMaterial);
    } else {
      remaining.push(epoch);
    }
  }
  return remaining;
}

/**
 * `WrapBackstop` fallback for sync pulls: fetches `GET /documents/{id}/dek-log`
 * to recover historical DEKs that could not be opened from the current sealed
 * keyring or retained container-KEK wraps (e.g. across a poisoned keyring or
 * severed predecessor bridge).
 */
async function recoverRemainingSyncEpochsFromDekLog(input: {
  readonly apiClient: DocumentDekLogApi;
  readonly bundlesByEpoch: ReadonlyMap<
    number,
    DocumentContentKeyBundleResponse
  >;
  readonly containerKeksByEpochId: ReadonlyMap<string, Uint8Array>;
  readonly contentKeysByEpoch: Map<number, Uint8Array>;
  readonly currentContentKey: Uint8Array;
  readonly currentContentKeyBundle: DocumentContentKeyBundleResponse;
  readonly missingEpochs: readonly number[];
  readonly resolveProjectionUserKey?: ProjectionUserKeyResolver | undefined;
  readonly trustedLocalProjection?: boolean | undefined;
  readonly writerAuthorization?:
    | DocumentWriterProjectionAuthorization
    | undefined;
  readonly writerProjection: DocumentWriterProjectionResponse;
}): Promise<Set<number>> {
  const recoveredEpochs = new Set<number>();
  const recovered = await recoverDocumentDekHistoryFromLog({
    apiClient: input.apiClient,
    containerKeksByEpochId: input.containerKeksByEpochId,
    currentBundle: input.currentContentKeyBundle,
    currentContentKey:
      input.currentContentKey.byteLength > 0 ? input.currentContentKey : null,
    documentId: input.writerProjection.documentId,
    resolveUserKey: input.resolveProjectionUserKey,
    trustedLocalProjection: input.trustedLocalProjection,
    writerAuthorization: input.writerAuthorization,
  });
  for (const epoch of input.missingEpochs) {
    const entry = recovered.entriesByEpoch.get(epoch);
    const bundle = input.bundlesByEpoch.get(epoch);
    if (
      entry &&
      bundle &&
      entry.contentKeyCommitment === bundle.contentKeyCommitment
    ) {
      input.contentKeysByEpoch.set(epoch, entry.keyMaterial);
      recoveredEpochs.add(epoch);
    }
  }
  return recoveredEpochs;
}

export async function applyDekLogFallbackToFailedEpochs(input: {
  readonly bundlesByEpoch: ReadonlyMap<
    number,
    DocumentContentKeyBundleResponse
  >;
  readonly containerKeksByEpochId: ReadonlyMap<string, Uint8Array>;
  readonly contentKeysByEpoch: Map<number, Uint8Array>;
  readonly currentContentKey: Uint8Array;
  readonly currentContentKeyBundle: DocumentContentKeyBundleResponse;
  readonly dekLogApi?: DocumentDekLogApi | undefined;
  readonly failedEpochs: HistoricalEpochUnwrapFailure[];
  readonly resolveProjectionUserKey?: ProjectionUserKeyResolver | undefined;
  readonly trustedLocalProjection?: boolean | undefined;
  readonly writerAuthorization?:
    | DocumentWriterProjectionAuthorization
    | undefined;
  readonly writerProjection: DocumentWriterProjectionResponse;
}): Promise<void> {
  if (input.failedEpochs.length === 0 || !input.dekLogApi) return;
  try {
    const recoveredEpochs = await recoverRemainingSyncEpochsFromDekLog({
      apiClient: input.dekLogApi,
      bundlesByEpoch: input.bundlesByEpoch,
      containerKeksByEpochId: input.containerKeksByEpochId,
      contentKeysByEpoch: input.contentKeysByEpoch,
      currentContentKey: input.currentContentKey,
      currentContentKeyBundle: input.currentContentKeyBundle,
      missingEpochs: input.failedEpochs.map((entry) => entry.contentKeyEpoch),
      resolveProjectionUserKey: input.resolveProjectionUserKey,
      trustedLocalProjection: input.trustedLocalProjection,
      writerAuthorization: input.writerAuthorization,
      writerProjection: input.writerProjection,
    });
    for (let index = input.failedEpochs.length - 1; index >= 0; index -= 1) {
      const failure = input.failedEpochs[index];
      if (failure && recoveredEpochs.has(failure.contentKeyEpoch)) {
        input.failedEpochs.splice(index, 1);
      }
    }
  } catch (error) {
    if (isKeyingVerificationError(error)) {
      throw error;
    }
    // Preserve the original per-epoch unwrap failure when dek-log is unavailable.
  }
}

export function extractDocumentDekLogApi(apiClient: {
  getDocumentDekLog?: DocumentDekLogApi["getDocumentDekLog"] | undefined;
}): DocumentDekLogApi | undefined {
  if (!apiClient.getDocumentDekLog) return undefined;
  return {
    getDocumentDekLog: apiClient.getDocumentDekLog.bind(apiClient),
  };
}

export async function assertResponseEncryptedRecords(
  updates: readonly DocumentSyncResponse["updates"][number][],
): Promise<void> {
  const inspections = await Promise.allSettled(
    updates.map(assertDocumentSyncUpdateEncryptedRecord),
  );
  const failures = inspections.flatMap((inspection, index) =>
    inspection.status === "rejected"
      ? [{ index, reason: inspection.reason }]
      : [],
  );
  const firstFailure = failures[0];
  if (failures.length === 1 && firstFailure) {
    throw firstFailure.reason;
  }
  if (failures.length > 1 && firstFailure) {
    const stage =
      isDocumentSyncUpdateIsolationError(firstFailure.reason) &&
      failures.every(
        ({ reason }) =>
          isDocumentSyncUpdateIsolationError(reason) &&
          reason.stage === firstFailure.reason.stage,
      )
        ? firstFailure.reason.stage
        : "encrypted_record";
    throw isolateDocumentSyncBatchError({
      cause: new Error("Multiple document encrypted records are invalid"),
      stage,
      updateIds: failures.map(({ index }) => updates[index]?.id ?? "unknown"),
    });
  }
}
