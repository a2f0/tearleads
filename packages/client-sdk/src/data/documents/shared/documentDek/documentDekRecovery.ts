import {
  computeDocumentContentKeyKeyringHash,
  deriveDocumentContentKeyCommitment,
  normalizeDocumentContentKeyKeyring,
  normalizeDocumentContentKeyPredecessorBridge,
  openDocumentContentKeyKeyring,
  unwrapContentKeyFromContainerKek,
  unwrapDocumentContentKeyPredecessorBridge,
  type VerifiedDocumentContentKeyKeyringEntry,
  verifyDocumentContentKeyKeyringEntry,
} from "@tearleads/crypto";
import type {
  DocumentContentKeyBundleResponse,
  DocumentDekLogEpochResponse,
} from "@tearleads/validators/response";
import {
  type DocumentWriterProjectionAuthorization,
  type ProjectionUserKeyResolver,
  verifyDocumentContentKeyBundleAuthorization,
} from "../../../keyingProjectionVerification";
import {
  type AggregatedDocumentDekLog,
  type DocumentDekLogApi,
  fetchDocumentDekLog,
} from "./documentDekLogFetch";

const MAX_KEYRING_HARVEST_ROUNDS = 4;

async function unwrapEpochKeyFromContainerWraps(input: {
  readonly containerKeksByEpochId: ReadonlyMap<string, Uint8Array>;
  readonly documentId: string;
  readonly epoch: DocumentDekLogEpochResponse;
}): Promise<Uint8Array | null> {
  for (const envelope of input.epoch.targets) {
    const containerKek = input.containerKeksByEpochId.get(
      envelope.containerKeyEpochId,
    );
    if (!containerKek) continue;
    try {
      const unwrapped = await unwrapContentKeyFromContainerKek({
        binding: {
          kind: "Document",
          objectId: input.documentId,
          contentKeyEpoch: input.epoch.contentKeyEpoch,
          containerId: envelope.containerId,
          containerKeyEpochId: envelope.containerKeyEpochId,
        },
        containerKek,
        envelope,
        origin: "stored",
      });
      if (unwrapped.byteLength !== 32) continue;
      const commitment = await deriveDocumentContentKeyCommitment({
        contentKey: unwrapped,
        contentKeyEpoch: input.epoch.contentKeyEpoch,
        documentId: input.documentId,
      });
      if (commitment === input.epoch.contentKeyCommitment) {
        return unwrapped;
      }
    } catch {
      // Try remaining retained target wraps.
    }
  }
  return null;
}

async function recoverPredecessorFromBridge(input: {
  readonly documentId: string;
  readonly epoch: DocumentDekLogEpochResponse;
  readonly predecessor: DocumentDekLogEpochResponse;
  readonly successorKey: Uint8Array;
}): Promise<Uint8Array | null> {
  if (input.epoch.predecessorBridge === null) return null;
  try {
    const bridge = normalizeDocumentContentKeyPredecessorBridge(
      input.epoch.predecessorBridge,
    );
    if (
      bridge.documentId !== input.documentId ||
      bridge.successorEpoch !== input.epoch.contentKeyEpoch ||
      bridge.successorCommitment !== input.epoch.contentKeyCommitment ||
      bridge.predecessorEpoch !== input.predecessor.contentKeyEpoch ||
      bridge.predecessorCommitment !== input.predecessor.contentKeyCommitment
    ) {
      return null;
    }
    const key = await unwrapDocumentContentKeyPredecessorBridge({
      bridge,
      expectedPredecessorCommitment: input.predecessor.contentKeyCommitment,
      successorContentKey: input.successorKey,
    });
    const commitment = await deriveDocumentContentKeyCommitment({
      contentKey: key,
      contentKeyEpoch: input.predecessor.contentKeyEpoch,
      documentId: input.documentId,
    });
    return commitment === input.predecessor.contentKeyCommitment ? key : null;
  } catch {
    return null;
  }
}

async function harvestDekLogKeyring(input: {
  readonly documentId: string;
  readonly epoch: DocumentDekLogEpochResponse;
  readonly epochByNumber: ReadonlyMap<number, DocumentDekLogEpochResponse>;
  readonly epochKey: Uint8Array;
  readonly recovered: Map<number, Uint8Array>;
}): Promise<void> {
  if (input.epoch.sealedKeyring === null) return;
  let entries: Awaited<ReturnType<typeof openDocumentContentKeyKeyring>>;
  try {
    entries = await openDocumentContentKeyKeyring({
      contentKeyEpoch: input.epoch.contentKeyEpoch,
      keyring: normalizeDocumentContentKeyKeyring(input.epoch.sealedKeyring),
      successorContentKey: input.epochKey,
    });
  } catch {
    return;
  }
  for (const entry of entries) {
    const target = input.epochByNumber.get(entry.contentKeyEpoch);
    if (!target || input.recovered.has(entry.contentKeyEpoch)) continue;
    if (entry.contentKeyCommitment !== target.contentKeyCommitment) continue;
    const commitment = await deriveDocumentContentKeyCommitment({
      contentKey: entry.keyMaterial,
      contentKeyEpoch: target.contentKeyEpoch,
      documentId: input.documentId,
    });
    if (commitment === target.contentKeyCommitment) {
      input.recovered.set(target.contentKeyEpoch, entry.keyMaterial);
    }
  }
}

function resolveHeadManifestForDekLog(
  writerAuthorization: DocumentWriterProjectionAuthorization,
) {
  const headManifest =
    writerAuthorization.headManifest ??
    [...writerAuthorization.documentManifestByHash.values()].sort(
      (left, right) => right.state.epoch - left.state.epoch,
    )[0];
  if (!headManifest) {
    throw new Error(
      "Document writer authorization is missing its head manifest",
    );
  }
  return headManifest;
}

async function verifyDekLogEpochAuthorizations(input: {
  readonly bounded: readonly DocumentDekLogEpochResponse[];
  readonly resolveUserKey: ProjectionUserKeyResolver;
  readonly writerAuthorization: DocumentWriterProjectionAuthorization;
}): Promise<void> {
  const headManifest = resolveHeadManifestForDekLog(input.writerAuthorization);
  for (let index = 0; index < input.bounded.length; index += 1) {
    const epoch = input.bounded[index];
    if (!epoch) continue;
    const previous = index > 0 ? input.bounded[index - 1] : null;
    await verifyDocumentContentKeyBundleAuthorization({
      bundle: epoch,
      containerPathByManifestHash:
        input.writerAuthorization.containerPathByManifestHash,
      documentManifestByHash: input.writerAuthorization.documentManifestByHash,
      expectedPredecessorCommitment: previous
        ? previous.contentKeyCommitment
        : null,
      headManifest,
      principalPolicies: input.writerAuthorization.principalPolicies,
      requireSealedKeyring: false,
      requireTargetsMatchOpening: false,
      resolveUserKey: input.resolveUserKey,
    });
  }
}

async function verifyDekLogEpochs(input: {
  readonly currentBundle: Pick<
    DocumentContentKeyBundleResponse,
    "contentKeyCommitment" | "contentKeyEpoch"
  >;
  readonly documentId: string;
  readonly log: AggregatedDocumentDekLog;
  readonly resolveUserKey?: ProjectionUserKeyResolver | undefined;
  readonly trustedLocalProjection?: boolean | undefined;
  readonly writerAuthorization?:
    | DocumentWriterProjectionAuthorization
    | undefined;
}): Promise<DocumentDekLogEpochResponse[]> {
  if (input.log.documentId !== input.documentId) {
    throw new Error("Document DEK log documentId is inconsistent");
  }
  const epochs = [...input.log.epochs].sort(
    (left, right) => left.contentKeyEpoch - right.contentKeyEpoch,
  );
  if (epochs.length < input.currentBundle.contentKeyEpoch) {
    throw new Error("Document DEK log is missing epochs");
  }
  const bounded = epochs.slice(0, input.currentBundle.contentKeyEpoch);
  for (let index = 0; index < bounded.length; index += 1) {
    if (bounded[index]?.contentKeyEpoch !== index + 1) {
      throw new Error("Document DEK log epochs are not contiguous");
    }
  }
  if (input.trustedLocalProjection !== true) {
    if (!input.writerAuthorization || !input.resolveUserKey) {
      throw new Error(
        "Document DEK log verification requires verified writer authorization",
      );
    }
    await verifyDekLogEpochAuthorizations({
      bounded,
      resolveUserKey: input.resolveUserKey,
      writerAuthorization: input.writerAuthorization,
    });
  }
  const tail = bounded.at(-1);
  if (
    !tail ||
    tail.contentKeyEpoch !== input.currentBundle.contentKeyEpoch ||
    tail.contentKeyCommitment !== input.currentBundle.contentKeyCommitment
  ) {
    throw new Error(
      "Document DEK log does not match the current content-key bundle",
    );
  }
  return bounded;
}

async function seedRecoveredKeysFromCurrentAndWraps(input: {
  readonly containerKeksByEpochId: ReadonlyMap<string, Uint8Array>;
  readonly currentBundle: Pick<
    DocumentContentKeyBundleResponse,
    "contentKeyCommitment" | "contentKeyEpoch"
  >;
  readonly currentContentKey: Uint8Array | null;
  readonly documentId: string;
  readonly epochs: readonly DocumentDekLogEpochResponse[];
}): Promise<Map<number, Uint8Array>> {
  const recovered = new Map<number, Uint8Array>();
  if (input.currentContentKey && input.currentContentKey.byteLength === 32) {
    const currentCommitment = await deriveDocumentContentKeyCommitment({
      contentKey: input.currentContentKey,
      contentKeyEpoch: input.currentBundle.contentKeyEpoch,
      documentId: input.documentId,
    });
    if (currentCommitment === input.currentBundle.contentKeyCommitment) {
      recovered.set(
        input.currentBundle.contentKeyEpoch,
        input.currentContentKey,
      );
    }
  }
  for (const epoch of input.epochs) {
    if (recovered.has(epoch.contentKeyEpoch)) continue;
    const unwrapped = await unwrapEpochKeyFromContainerWraps({
      containerKeksByEpochId: input.containerKeksByEpochId,
      documentId: input.documentId,
      epoch,
    });
    if (unwrapped) {
      recovered.set(epoch.contentKeyEpoch, unwrapped);
    }
  }
  return recovered;
}

async function runDescendingBridgeAndKeyringPass(input: {
  readonly documentId: string;
  readonly epochByNumber: ReadonlyMap<number, DocumentDekLogEpochResponse>;
  readonly epochs: readonly DocumentDekLogEpochResponse[];
  readonly recovered: Map<number, Uint8Array>;
}): Promise<void> {
  for (let index = input.epochs.length - 1; index >= 1; index -= 1) {
    const epoch = input.epochs[index];
    const predecessor = input.epochs[index - 1];
    const epochKey = epoch ? input.recovered.get(epoch.contentKeyEpoch) : null;
    if (!epoch || !predecessor || !epochKey) continue;
    await harvestDekLogKeyring({
      documentId: input.documentId,
      epoch,
      epochByNumber: input.epochByNumber,
      epochKey,
      recovered: input.recovered,
    });
    if (input.recovered.has(predecessor.contentKeyEpoch)) continue;
    const bridged = await recoverPredecessorFromBridge({
      documentId: input.documentId,
      epoch,
      predecessor,
      successorKey: epochKey,
    });
    if (bridged) {
      input.recovered.set(predecessor.contentKeyEpoch, bridged);
    }
  }
}

async function harvestHistoricalKeyringsForMissingEpochs(input: {
  readonly apiClient: DocumentDekLogApi;
  readonly currentEpoch: number;
  readonly documentId: string;
  readonly epochByNumber: ReadonlyMap<number, DocumentDekLogEpochResponse>;
  readonly epochs: readonly DocumentDekLogEpochResponse[];
  readonly recovered: Map<number, Uint8Array>;
}): Promise<void> {
  const harvestedEpochs = new Set<number>([input.currentEpoch]);
  for (let round = 0; round < MAX_KEYRING_HARVEST_ROUNDS; round += 1) {
    const highestMissing = [...input.epochs]
      .reverse()
      .find(
        (epoch) => !input.recovered.has(epoch.contentKeyEpoch),
      )?.contentKeyEpoch;
    if (highestMissing === undefined) return;
    const candidate = [...input.epochs]
      .reverse()
      .find(
        (epoch) =>
          epoch.contentKeyEpoch > highestMissing &&
          epoch.contentKeyEpoch >= 2 &&
          input.recovered.has(epoch.contentKeyEpoch) &&
          !harvestedEpochs.has(epoch.contentKeyEpoch),
      );
    if (!candidate) return;
    harvestedEpochs.add(candidate.contentKeyEpoch);
    const targetedPage = await input.apiClient.getDocumentDekLog(
      input.documentId,
      {
        afterKeyEpoch: candidate.contentKeyEpoch - 1,
        keyringForEpoch: candidate.contentKeyEpoch,
      },
    );
    if (!targetedPage || targetedPage.documentId !== input.documentId) continue;
    const matched = targetedPage.epochs.find(
      (entry) => entry.contentKeyEpoch === candidate.contentKeyEpoch,
    );
    const candidateKey = input.recovered.get(candidate.contentKeyEpoch);
    if (!matched?.sealedKeyring || !candidateKey) continue;
    const keyringHash = await computeDocumentContentKeyKeyringHash(
      normalizeDocumentContentKeyKeyring(matched.sealedKeyring),
    );
    if (keyringHash !== candidate.signedBundle.sealedKeyringHash) continue;
    await harvestDekLogKeyring({
      documentId: input.documentId,
      epoch: matched,
      epochByNumber: input.epochByNumber,
      epochKey: candidateKey,
      recovered: input.recovered,
    });
    await runDescendingBridgeAndKeyringPass(input);
  }
}

export interface DocumentDekLogRecoveryResult {
  readonly entriesByEpoch: ReadonlyMap<
    number,
    VerifiedDocumentContentKeyKeyringEntry
  >;
  readonly missingEpochs: readonly number[];
}

/**
 * Full `WrapBackstop` + bridge-walk + historical keyring harvest over
 * `GET /documents/{documentId}/dek-log` (#3588 Option C1).
 *
 * Recovers every reachable epoch `1 .. currentEpoch` even across poisoned
 * keyrings or severed predecessor bridges, verifying every recovered DEK
 * against its writer-signed `contentKeyCommitment`.
 */
export async function recoverDocumentDekHistoryFromLog(input: {
  readonly apiClient: DocumentDekLogApi;
  readonly containerKeksByEpochId: ReadonlyMap<string, Uint8Array>;
  readonly currentBundle: Pick<
    DocumentContentKeyBundleResponse,
    "contentKeyCommitment" | "contentKeyEpoch"
  >;
  readonly currentContentKey: Uint8Array | null;
  readonly documentId: string;
  readonly resolveUserKey?: ProjectionUserKeyResolver | undefined;
  readonly trustedLocalProjection?: boolean | undefined;
  readonly writerAuthorization?:
    | DocumentWriterProjectionAuthorization
    | undefined;
}): Promise<DocumentDekLogRecoveryResult> {
  const initialLog = await fetchDocumentDekLog({
    apiClient: input.apiClient,
    documentId: input.documentId,
    keyringForEpoch: input.currentBundle.contentKeyEpoch,
  });
  const epochs = await verifyDekLogEpochs({
    currentBundle: input.currentBundle,
    documentId: input.documentId,
    log: initialLog,
    resolveUserKey: input.resolveUserKey,
    trustedLocalProjection: input.trustedLocalProjection,
    writerAuthorization: input.writerAuthorization,
  });
  const epochByNumber = new Map(
    epochs.map((epoch) => [epoch.contentKeyEpoch, epoch]),
  );
  const recovered = await seedRecoveredKeysFromCurrentAndWraps({
    containerKeksByEpochId: input.containerKeksByEpochId,
    currentBundle: input.currentBundle,
    currentContentKey: input.currentContentKey,
    documentId: input.documentId,
    epochs,
  });
  await runDescendingBridgeAndKeyringPass({
    documentId: input.documentId,
    epochByNumber,
    epochs,
    recovered,
  });
  await harvestHistoricalKeyringsForMissingEpochs({
    apiClient: input.apiClient,
    currentEpoch: input.currentBundle.contentKeyEpoch,
    documentId: input.documentId,
    epochByNumber,
    epochs,
    recovered,
  });

  const entriesByEpoch = new Map<
    number,
    VerifiedDocumentContentKeyKeyringEntry
  >();
  const missingEpochs: number[] = [];
  for (const epoch of epochs) {
    const keyMaterial = recovered.get(epoch.contentKeyEpoch);
    if (!keyMaterial) {
      missingEpochs.push(epoch.contentKeyEpoch);
      continue;
    }
    entriesByEpoch.set(
      epoch.contentKeyEpoch,
      await verifyDocumentContentKeyKeyringEntry({
        documentId: input.documentId,
        entry: {
          contentKeyEpoch: epoch.contentKeyEpoch,
          contentKeyCommitment: epoch.contentKeyCommitment,
          keyMaterial,
        },
        expectedCommitment: epoch.contentKeyCommitment,
      }),
    );
  }
  return { entriesByEpoch, missingEpochs };
}
