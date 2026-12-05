import type {
  DocumentContentKeyBundleResponse,
  DocumentSyncResponse,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import { encryptDocumentPendingUpdate } from "../../../data/documents/shared/crypto";
import type { DocumentDekLogApi } from "../../../data/documents/shared/documentDek";
import {
  ContainerKekHistoryUnavailableError,
  collectContainerKeksForDocumentSync,
  DocumentContentKeyUnavailableError,
  DocumentHistoryUnavailableError,
  unwrapDocumentContentKeyFromBundle,
} from "../../../data/documents/shared/projection";
import type { ProjectionVerificationOptions } from "../../../data/documents/shared/projection/projectionVerificationOptions";
import { projectionVerificationOptions } from "../../../data/documents/shared/projection/projectionVerificationOptions";
import { readWriteHeader } from "../../../data/documents/shared/readers";
import { openDocumentContentKey } from "../../../data/documents/shared/sync/contentKeyCommitment";
import type { DocumentSyncPreparedUpdate } from "../../../data/documents/shared/sync/documentSyncTypes";
import { isolateDocumentSyncBatchError } from "../../../data/documents/shared/sync/documentSyncUpdateIsolation";
import type { DocumentWriterProjectionAuthorization } from "../../../data/keyingProjectionVerification";
import type { PendingUpdateRecord } from "../../../data/persistence/documents/records";
import { isKeyingVerificationError } from "../../../data/shared/securityIncidents";
import type { UnwrapSecretKey } from "../../../data/shared/unwrapSecretKeys";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import {
  applyDekLogFallbackToFailedEpochs,
  assertResponseEncryptedRecords,
  type HistoricalEpochUnwrapFailure,
  resolveHistoricalContentKeysFromCurrentKeyring,
  syncResponseContentKeyBundlesByEpoch,
  syncResponseUpdatesByContentKeyEpoch,
  verifyHistoricalSyncContentKeyBundle,
} from "./syncHistoricalContentKeys";

type SyncResponseUpdate = DocumentSyncResponse["updates"][number];
type RawHistoryUnavailableCause =
  | DocumentContentKeyUnavailableError
  | DocumentHistoryUnavailableError;

function isRawHistoryUnavailableCause(
  error: unknown,
): error is RawHistoryUnavailableCause {
  return (
    error instanceof DocumentContentKeyUnavailableError ||
    (error instanceof DocumentHistoryUnavailableError &&
      error.historyCause instanceof ContainerKekHistoryUnavailableError)
  );
}

type RawHistoryUnavailableValidator = (input: {
  contentKeysByEpoch: ReadonlyMap<number, Uint8Array>;
  updates: readonly SyncResponseUpdate[];
}) => void | Promise<void>;

/** A raw recovery cannot reconstruct history without this retained epoch. */
export class DocumentRawHistoryUnavailableError extends Error {
  readonly code = "document_raw_history_epoch_unavailable";

  constructor(
    readonly contentKeyEpoch: number,
    cause: unknown,
  ) {
    super(
      `Document raw-history recovery cannot decrypt content-key epoch ${contentKeyEpoch}`,
      { cause },
    );
    this.name = "DocumentRawHistoryUnavailableError";
  }
}

async function throwRawHistoryUnavailable(input: {
  contentKeysByEpoch: ReadonlyMap<number, Uint8Array>;
  response: DocumentSyncResponse;
  unavailable: { cause: RawHistoryUnavailableCause; contentKeyEpoch: number };
  validate?: RawHistoryUnavailableValidator | undefined;
}): Promise<never> {
  await assertResponseEncryptedRecords(input.response.updates);
  await input.validate?.({
    contentKeysByEpoch: input.contentKeysByEpoch,
    updates: input.response.updates.filter((update) =>
      input.contentKeysByEpoch.has(
        readWriteHeader(
          update.writeHeader,
          "Document sync response write header",
        ).contentKeyEpoch,
      ),
    ),
  });
  throw new DocumentRawHistoryUnavailableError(
    input.unavailable.contentKeyEpoch,
    input.unavailable.cause,
  );
}

/**
 * Encrypts what a sync sends, in request order: a heal's rotation baseline
 * segments, which the baseline writer encrypted already, then the pending
 * updates. The baseline signs the processed cursor its version covers the
 * recorded frontier of (`writeRotationBaseline`), so the API asks it to
 * cover only updates committed after the cursor.
 */
export async function prepareDocumentOutgoingUpdates(input: {
  /** A heal's baseline segments, as its request carries them. */
  baselineSegments?: readonly DocumentSyncPreparedUpdate[] | undefined;
  contentKey: Uint8Array;
  contentKeyEpoch: number;
  documentId: string;
  organizationId: string;
  pendingUpdates: readonly PendingUpdateRecord[];
}): Promise<DocumentSyncPreparedUpdate[]> {
  const baselineSegments = input.baselineSegments ?? [];
  if (input.pendingUpdates.length === 0) {
    return [...baselineSegments];
  }
  const contentKey = await openDocumentContentKey(input);
  const ordinaryUpdates = await Promise.all(
    input.pendingUpdates.map(async (update) => {
      const encrypted = await encryptDocumentPendingUpdate({
        contentKey,
        contentKeyEpoch: input.contentKeyEpoch,
        documentId: input.documentId,
        organizationId: input.organizationId,
        update,
      });

      return {
        contentRecordId: encrypted.contentRecordId,
        dependencyVersionVector: encrypted.dependencyVersionVector,
        encryptedData: encrypted.encryptedData,
        id: update.id,
        partialStartVersionVector: update.partialStartVersionVector,
        partialEndVersionVector: update.partialEndVersionVector,
        metadataHash: encrypted.metadataHash,
        ciphertextHash: encrypted.ciphertextHash,
        plaintextHash: encrypted.plaintextHash,
      };
    }),
  );
  return [...baselineSegments, ...ordinaryUpdates];
}

function assertBundleMatchesUpdateHeaders(input: {
  bundle: DocumentContentKeyBundleResponse;
  requireOriginalTargets: boolean;
  updates: readonly SyncResponseUpdate[];
}): void {
  for (const update of input.updates) {
    const header = readWriteHeader(
      update.writeHeader,
      "Document sync response write header",
    );
    if (
      header.objectId !== input.bundle.documentId ||
      header.contentKeyEpoch !== input.bundle.contentKeyEpoch ||
      (input.requireOriginalTargets &&
        (header.accessManifestHash !== input.bundle.linkSetManifestHash ||
          header.targetHash !== input.bundle.targetHash))
    ) {
      throw new Error(
        input.requireOriginalTargets
          ? "Document sync response content key is unavailable and its bundle differs from the original update headers"
          : "Document sync response content-key bundle does not match its update headers",
      );
    }
  }
}

/**
 * Linking can rewrap a retained key at the same content epoch. Its latest bundle
 * then has newer targets than older signed updates. An unwrapped key must match
 * the epoch's content-key commitment (`unwrapDocumentContentKeyFromBundle`),
 * and each update's signed envelope must name that commitment before it is
 * decrypted; the update's own historical manifest, targets and signature are
 * verified independently before this step.
 *
 * If the key cannot be recovered, require the original target commitments before
 * calling that an availability failure. Substituted unavailable targets must
 * still be quarantined, never disguised as legitimate missing history.
 */
async function unwrapHistoricalContentKey(input: {
  bundle: DocumentContentKeyBundleResponse;
  documentId: string;
  collectedKeks: Awaited<
    ReturnType<typeof collectContainerKeksForDocumentSync>
  >;
  updates: readonly SyncResponseUpdate[];
}): Promise<Uint8Array> {
  assertBundleMatchesUpdateHeaders({ ...input, requireOriginalTargets: false });
  try {
    return await unwrapDocumentContentKeyFromBundle(
      input.bundle,
      input.documentId,
      input.collectedKeks.keksByEpochId,
      input.collectedKeks.predecessorFailuresByEpochId,
      input.collectedKeks.unattributedPredecessorFailuresByContainerId,
    );
  } catch (error) {
    if (isRawHistoryUnavailableCause(error)) {
      assertBundleMatchesUpdateHeaders({
        ...input,
        requireOriginalTargets: true,
      });
    }
    throw error;
  }
}

/** @internal Keeps epoch-wide failures anonymous and integrity failures typed. */
export function throwDocumentSyncContentKeyFailure(input: {
  cause: unknown;
  updates: readonly SyncResponseUpdate[];
}): never {
  if (isKeyingVerificationError(input.cause)) {
    throw input.cause;
  }
  if (
    input.cause instanceof DocumentHistoryUnavailableError &&
    isKeyingVerificationError(input.cause.historyCause)
  ) {
    throw input.cause.historyCause;
  }
  throw isolateDocumentSyncBatchError({
    cause: input.cause,
    stage: "content_key",
    updateIds: input.updates.map((update) => update.id),
  });
}

function requireContentKeyBundle(
  bundlesByEpoch: ReturnType<typeof syncResponseContentKeyBundlesByEpoch>,
  contentKeyEpoch: number,
  updates: readonly SyncResponseUpdate[],
) {
  const bundle = bundlesByEpoch.get(contentKeyEpoch);
  if (!bundle) {
    throwDocumentSyncContentKeyFailure({
      cause: new Error("Document sync response content-key bundle missing"),
      updates,
    });
  }
  return bundle;
}

async function verifyMissingSyncContentKeyBundles(input: {
  readonly bundlesByEpoch: ReturnType<
    typeof syncResponseContentKeyBundlesByEpoch
  >;
  readonly missingContentKeyEpochs: readonly number[];
  readonly missingUpdates: readonly SyncResponseUpdate[];
  readonly resolveProjectionUserKey?:
    | ProjectionVerificationOptions["resolveProjectionUserKey"]
    | undefined;
  readonly trustedLocalProjection?: boolean | undefined;
  readonly updatesByContentKeyEpoch: ReadonlyMap<
    number,
    readonly SyncResponseUpdate[]
  >;
  readonly writerAuthorization?:
    | DocumentWriterProjectionAuthorization
    | undefined;
}): Promise<void> {
  for (const contentKeyEpoch of input.missingContentKeyEpochs) {
    const responseUpdates =
      input.updatesByContentKeyEpoch.get(contentKeyEpoch) ??
      input.missingUpdates;
    const bundle = requireContentKeyBundle(
      input.bundlesByEpoch,
      contentKeyEpoch,
      responseUpdates,
    );
    try {
      assertBundleMatchesUpdateHeaders({
        bundle,
        requireOriginalTargets: false,
        updates: responseUpdates,
      });
      await verifyHistoricalSyncContentKeyBundle({
        bundle,
        resolveProjectionUserKey: input.resolveProjectionUserKey,
        trustedLocalProjection: input.trustedLocalProjection,
        writerAuthorization: input.writerAuthorization,
      });
    } catch (error) {
      throwDocumentSyncContentKeyFailure({
        cause: error,
        updates: responseUpdates,
      });
    }
  }
}

async function unwrapRemainingHistoricalEpochs(input: {
  readonly bundlesByEpoch: ReturnType<
    typeof syncResponseContentKeyBundlesByEpoch
  >;
  readonly collectedKeks: Awaited<
    ReturnType<typeof collectContainerKeksForDocumentSync>
  >;
  readonly contentKeysByEpoch: Map<number, Uint8Array>;
  readonly documentId: string;
  readonly missingUpdates: readonly SyncResponseUpdate[];
  readonly remainingEpochs: readonly number[];
  readonly updatesByContentKeyEpoch: ReadonlyMap<
    number,
    readonly SyncResponseUpdate[]
  >;
}): Promise<HistoricalEpochUnwrapFailure[]> {
  const failedEpochs: HistoricalEpochUnwrapFailure[] = [];
  for (const contentKeyEpoch of input.remainingEpochs) {
    const responseUpdates =
      input.updatesByContentKeyEpoch.get(contentKeyEpoch) ??
      input.missingUpdates;
    const bundle = requireContentKeyBundle(
      input.bundlesByEpoch,
      contentKeyEpoch,
      responseUpdates,
    );
    try {
      input.contentKeysByEpoch.set(
        bundle.contentKeyEpoch,
        await unwrapHistoricalContentKey({
          bundle,
          collectedKeks: input.collectedKeks,
          documentId: input.documentId,
          updates: responseUpdates,
        }),
      );
    } catch (error) {
      failedEpochs.push({ contentKeyEpoch, error, updates: responseUpdates });
    }
  }
  return failedEpochs;
}

async function handleRemainingHistoricalFailures(input: {
  readonly contentKeysByEpoch: ReadonlyMap<number, Uint8Array>;
  readonly failedEpochs: readonly HistoricalEpochUnwrapFailure[];
  readonly historyMode?: "raw" | undefined;
  readonly onRawHistoryUnavailable?: RawHistoryUnavailableValidator | undefined;
  readonly response: DocumentSyncResponse;
}): Promise<void> {
  let unavailableRawHistory:
    | { cause: RawHistoryUnavailableCause; contentKeyEpoch: number }
    | undefined;
  for (const failure of input.failedEpochs) {
    if (
      input.historyMode === "raw" &&
      isRawHistoryUnavailableCause(failure.error)
    ) {
      unavailableRawHistory ??= {
        cause: failure.error,
        contentKeyEpoch: failure.contentKeyEpoch,
      };
      continue;
    }
    throwDocumentSyncContentKeyFailure({
      cause: failure.error,
      updates: failure.updates,
    });
  }
  if (unavailableRawHistory) {
    await throwRawHistoryUnavailable({
      contentKeysByEpoch: input.contentKeysByEpoch,
      response: input.response,
      unavailable: unavailableRawHistory,
      validate: input.onRawHistoryUnavailable,
    });
  }
}

export async function unwrapDocumentSyncResponseContentKeys(
  input: {
    currentContentKey: Uint8Array;
    /** The bundle the sync was planned against; it wraps `currentContentKey`. */
    currentContentKeyBundle: DocumentContentKeyBundleResponse;
    dekLogApi?: DocumentDekLogApi | undefined;
    execSql?: ExecSql | undefined;
    historyMode?: "raw" | undefined;
    /** @internal Validate every decryptable sibling before raw availability wins. */
    onRawHistoryUnavailable?: RawHistoryUnavailableValidator | undefined;
    response: DocumentSyncResponse;
    targetSecretKey: UnwrapSecretKey;
    writerAuthorization?: DocumentWriterProjectionAuthorization | undefined;
    writerProjection: DocumentWriterProjectionResponse;
  } & ProjectionVerificationOptions,
): Promise<ReadonlyMap<number, Uint8Array>> {
  const currentEpoch = input.currentContentKeyBundle.contentKeyEpoch;
  const contentKeysByEpoch = new Map<number, Uint8Array>(
    input.currentContentKey.byteLength > 0
      ? [[currentEpoch, input.currentContentKey]]
      : [],
  );
  const updatesByContentKeyEpoch = syncResponseUpdatesByContentKeyEpoch(
    input.response,
  );
  const missingContentKeyEpochs = [...updatesByContentKeyEpoch.keys()]
    .filter((epoch) => !contentKeysByEpoch.has(epoch))
    .sort((left, right) => left - right);
  if (missingContentKeyEpochs.length === 0) return contentKeysByEpoch;
  const missingUpdates = missingContentKeyEpochs.flatMap(
    (epoch) => updatesByContentKeyEpoch.get(epoch) ?? [],
  );
  let bundlesByEpoch: ReturnType<typeof syncResponseContentKeyBundlesByEpoch>;
  try {
    bundlesByEpoch = syncResponseContentKeyBundlesByEpoch(
      input.currentContentKeyBundle,
      input.response,
    );
  } catch (error) {
    throwDocumentSyncContentKeyFailure({
      cause: error,
      updates: missingUpdates,
    });
  }
  await verifyMissingSyncContentKeyBundles({
    bundlesByEpoch,
    missingContentKeyEpochs,
    missingUpdates,
    resolveProjectionUserKey: input.resolveProjectionUserKey,
    trustedLocalProjection: input.trustedLocalProjection,
    updatesByContentKeyEpoch,
    writerAuthorization: input.writerAuthorization,
  });

  // O(1) fast path: open the current epoch's sealed DEK keyring and cross-check
  // each entry's commitment against its verified historical signedBundle.
  const remainingEpochs = await resolveHistoricalContentKeysFromCurrentKeyring({
    bundlesByEpoch,
    contentKeysByEpoch,
    currentContentKey: input.currentContentKey,
    currentContentKeyBundle: input.currentContentKeyBundle,
    documentId: input.writerProjection.documentId,
    missingEpochs: missingContentKeyEpochs,
  });
  if (remainingEpochs.length === 0) return contentKeysByEpoch;

  const collectedKeks = await collectContainerKeksForDocumentSync({
    execSql: input.execSql,
    secretKey: input.targetSecretKey,
    writerProjection: input.writerProjection,
    ...projectionVerificationOptions(input),
  });
  const failedEpochs = await unwrapRemainingHistoricalEpochs({
    bundlesByEpoch,
    collectedKeks,
    contentKeysByEpoch,
    documentId: input.writerProjection.documentId,
    missingUpdates,
    remainingEpochs,
    updatesByContentKeyEpoch,
  });
  await applyDekLogFallbackToFailedEpochs({
    bundlesByEpoch,
    containerKeksByEpochId: collectedKeks.keksByEpochId,
    contentKeysByEpoch,
    currentContentKey: input.currentContentKey,
    currentContentKeyBundle: input.currentContentKeyBundle,
    dekLogApi: input.dekLogApi,
    failedEpochs,
    resolveProjectionUserKey: input.resolveProjectionUserKey,
    trustedLocalProjection: input.trustedLocalProjection,
    writerAuthorization: input.writerAuthorization,
    writerProjection: input.writerProjection,
  });
  await handleRemainingHistoricalFailures({
    contentKeysByEpoch,
    failedEpochs,
    historyMode: input.historyMode,
    onRawHistoryUnavailable: input.onRawHistoryUnavailable,
    response: input.response,
  });
  return contentKeysByEpoch;
}
