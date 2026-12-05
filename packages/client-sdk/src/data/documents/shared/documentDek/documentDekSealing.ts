import {
  compareCanonicalStrings,
  computeDocumentContentKeyKeyringHash,
  computeDocumentContentKeyPredecessorBridgeHash,
  createDocumentContentKeyPredecessorBridge,
  type DocumentContentKeyKeyring,
  type DocumentContentKeyPredecessorBridge,
  deriveDocumentContentKeyCommitment,
  normalizeDocumentContentKeyKeyring,
  normalizeDocumentContentKeyPredecessorBridge,
  openDocumentContentKeyKeyring,
  type SignedDocumentContentKeyBundle,
  sealDocumentContentKeyKeyring,
  signDocumentContentKeyBundle,
  unwrapDocumentContentKeyPredecessorBridge,
  type VerifiedDocumentContentKeyKeyringEntry,
  verifyDocumentContentKeyKeyringEntry,
} from "@tearleads/crypto";
import type { DocumentContentKeyBundleResponse } from "@tearleads/validators/response";
import type {
  DocumentWriterProjectionAuthorization,
  ProjectionUserKeyResolver,
} from "../../../keyingProjectionVerification";
import type { DocumentCreateAuthor } from "../types";
import type { DocumentDekLogApi } from "./documentDekLogFetch";
import { recoverDocumentDekHistoryFromLog } from "./documentDekRecovery";

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return (
    left.byteLength === right.byteLength &&
    left.every((byte, index) => byte === right[index])
  );
}

async function predecessorBridgeMatchesKeyring(input: {
  readonly contentKeyEpoch: number;
  readonly currentContentKey: Uint8Array;
  readonly lastEntry:
    | Awaited<ReturnType<typeof openDocumentContentKeyKeyring>>[number]
    | undefined;
  readonly predecessorBridge: DocumentContentKeyBundleResponse["predecessorBridge"];
}): Promise<boolean> {
  if (input.predecessorBridge === null) return true;
  try {
    const bridge = normalizeDocumentContentKeyPredecessorBridge(
      input.predecessorBridge,
    );
    const bridgedPredecessor = await unwrapDocumentContentKeyPredecessorBridge({
      bridge,
      expectedPredecessorCommitment: bridge.predecessorCommitment,
      successorContentKey: input.currentContentKey,
    });
    return (
      input.lastEntry !== undefined &&
      input.lastEntry.contentKeyEpoch === input.contentKeyEpoch - 1 &&
      input.lastEntry.contentKeyCommitment === bridge.predecessorCommitment &&
      sameBytes(input.lastEntry.keyMaterial, bridgedPredecessor)
    );
  } catch {
    return false;
  }
}

/**
 * Fast O(1) path: opens the current epoch's `sealedKeyring` using
 * `currentContentKey`, cross-checks `predecessorBridge` on epoch `e - 1`, and
 * verifies every entry `1 .. (e - 1)` against its self-declared commitment.
 *
 * Returns `null` on any missing/corrupt/undecryptable keyring or bridge
 * disagreement so the caller falls back cleanly to `WrapBackstop` via
 * `GET /documents/{documentId}/dek-log`.
 */
export async function openVerifiedDocumentKeyringEntries(input: {
  readonly bundle: Pick<
    DocumentContentKeyBundleResponse,
    "contentKeyEpoch" | "predecessorBridge" | "sealedKeyring"
  >;
  readonly currentContentKey: Uint8Array;
  readonly documentId: string;
}): Promise<VerifiedDocumentContentKeyKeyringEntry[] | null> {
  const { contentKeyEpoch } = input.bundle;
  if (contentKeyEpoch === 1) return [];
  if (input.bundle.sealedKeyring === null) return null;

  let opened: Awaited<ReturnType<typeof openDocumentContentKeyKeyring>>;
  try {
    opened = await openDocumentContentKeyKeyring({
      contentKeyEpoch,
      keyring: normalizeDocumentContentKeyKeyring(input.bundle.sealedKeyring),
      successorContentKey: input.currentContentKey,
    });
  } catch {
    return null;
  }
  if (opened.length !== contentKeyEpoch - 1) return null;
  const bridgeMatches = await predecessorBridgeMatchesKeyring({
    contentKeyEpoch,
    currentContentKey: input.currentContentKey,
    lastEntry: opened.at(-1),
    predecessorBridge: input.bundle.predecessorBridge,
  });
  if (!bridgeMatches) return null;

  const verified: VerifiedDocumentContentKeyKeyringEntry[] = [];
  for (let index = 0; index < opened.length; index += 1) {
    const entry = opened[index];
    if (!entry || entry.contentKeyEpoch !== index + 1) return null;
    try {
      verified.push(
        await verifyDocumentContentKeyKeyringEntry({
          documentId: input.documentId,
          entry,
          expectedCommitment: entry.contentKeyCommitment,
        }),
      );
    } catch {
      return null;
    }
  }
  return verified;
}

/**
 * Recovers the complete verified predecessor DEK table `1 .. currentEpoch`
 * required to seal a rotation `currentEpoch -> currentEpoch + 1`:
 * - Epoch 1: immediately verifies `[1]` with zero extra work.
 * - Epoch >= 2: tries the O(1) fast path (`currentBundle.sealedKeyring` +
 *   `predecessorBridge` check), and on any missing or poisoned keyring falls
 *   back to `recoverDocumentDekHistoryFromLog` (`WrapBackstop`) so the next
 *   rotation automatically repairs the keyring.
 */
export async function recoverDocumentContentKeysForRotation(input: {
  readonly apiClient?: DocumentDekLogApi | undefined;
  readonly containerKeksByEpochId: ReadonlyMap<string, Uint8Array>;
  readonly currentBundle: Pick<
    DocumentContentKeyBundleResponse,
    | "contentKeyCommitment"
    | "contentKeyEpoch"
    | "predecessorBridge"
    | "sealedKeyring"
  >;
  readonly currentContentKey: Uint8Array;
  readonly documentId: string;
  readonly resolveUserKey?: ProjectionUserKeyResolver | undefined;
  readonly trustedLocalProjection?: boolean | undefined;
  readonly writerAuthorization?:
    | DocumentWriterProjectionAuthorization
    | undefined;
}): Promise<VerifiedDocumentContentKeyKeyringEntry[]> {
  const currentEntry = await verifyDocumentContentKeyKeyringEntry({
    documentId: input.documentId,
    entry: {
      contentKeyEpoch: input.currentBundle.contentKeyEpoch,
      contentKeyCommitment: input.currentBundle.contentKeyCommitment,
      keyMaterial: input.currentContentKey,
    },
    expectedCommitment: input.currentBundle.contentKeyCommitment,
  });
  if (input.currentBundle.contentKeyEpoch === 1) {
    return [currentEntry];
  }

  const fastEntries = await openVerifiedDocumentKeyringEntries({
    bundle: input.currentBundle,
    currentContentKey: input.currentContentKey,
    documentId: input.documentId,
  });
  if (fastEntries !== null) {
    return [...fastEntries, currentEntry];
  }

  if (!input.apiClient) {
    throw new Error(
      `Document content-key keyring at epoch ${input.currentBundle.contentKeyEpoch} could not be opened and no DEK log client is available for recovery`,
    );
  }
  const recovered = await recoverDocumentDekHistoryFromLog({
    apiClient: input.apiClient,
    containerKeksByEpochId: input.containerKeksByEpochId,
    currentBundle: input.currentBundle,
    currentContentKey: input.currentContentKey,
    documentId: input.documentId,
    resolveUserKey: input.resolveUserKey,
    trustedLocalProjection: input.trustedLocalProjection,
    writerAuthorization: input.writerAuthorization,
  });
  if (recovered.missingEpochs.length > 0) {
    throw new Error(
      `Document DEK history recovery is missing epoch(s): ${recovered.missingEpochs.join(", ")}`,
    );
  }

  const ordered: VerifiedDocumentContentKeyKeyringEntry[] = [];
  for (
    let epoch = 1;
    epoch <= input.currentBundle.contentKeyEpoch;
    epoch += 1
  ) {
    const entry = recovered.entriesByEpoch.get(epoch);
    if (!entry) {
      throw new Error(`Document DEK history recovery omitted epoch ${epoch}`);
    }
    ordered.push(entry);
  }
  return ordered;
}

/**
 * Seals the cryptographic artifacts (`predecessorBridge`, `sealedKeyring`, and
 * writer-signed `SignedDocumentContentKeyBundle`) for a rotation opening
 * `successorEpoch = predecessorEpoch + 1` (#3588 Option C1).
 */
export async function sealRotatedDocumentContentKeyBundleArtifacts(input: {
  readonly author: DocumentCreateAuthor;
  readonly authorizingManifestHashes: readonly string[];
  readonly documentId: string;
  readonly linkSetManifestHash: string;
  readonly openingContainerManifestHashes: readonly string[];
  readonly organizationId: string;
  readonly priorEntries: readonly VerifiedDocumentContentKeyKeyringEntry[];
  readonly signedAt: string;
  readonly successorContentKey: Uint8Array;
  readonly successorEpoch: number;
}): Promise<{
  readonly contentKeyCommitment: string;
  readonly predecessorBridge: DocumentContentKeyPredecessorBridge;
  readonly sealedKeyring: DocumentContentKeyKeyring;
  readonly signedBundle: SignedDocumentContentKeyBundle;
}> {
  const predecessorEpoch = input.successorEpoch - 1;
  const predecessorEntry = input.priorEntries.at(-1);
  if (
    !predecessorEntry ||
    predecessorEntry.contentKeyEpoch !== predecessorEpoch ||
    input.priorEntries.length !== predecessorEpoch
  ) {
    throw new Error(
      `Expected ${predecessorEpoch} verified predecessor DEK entries for rotation to epoch ${input.successorEpoch}`,
    );
  }
  const contentKeyCommitment = await deriveDocumentContentKeyCommitment({
    contentKey: input.successorContentKey,
    contentKeyEpoch: input.successorEpoch,
    documentId: input.documentId,
  });
  const predecessorBridge = await createDocumentContentKeyPredecessorBridge({
    documentId: input.documentId,
    predecessorCommitment: predecessorEntry.contentKeyCommitment,
    predecessorContentKey: predecessorEntry.keyMaterial,
    predecessorEpoch,
    successorCommitment: contentKeyCommitment,
    successorContentKey: input.successorContentKey,
    successorEpoch: input.successorEpoch,
  });
  const sealedKeyring = await sealDocumentContentKeyKeyring({
    contentKeyEpoch: input.successorEpoch,
    documentId: input.documentId,
    entries: input.priorEntries,
    successorContentKey: input.successorContentKey,
    successorContentKeyCommitment: contentKeyCommitment,
  });
  const signedBundle = signDocumentContentKeyBundle(
    {
      version: 1,
      documentId: input.documentId,
      organizationId: input.organizationId,
      linkSetManifestHash: input.linkSetManifestHash,
      openingContainerManifestHashes: [
        ...new Set(input.openingContainerManifestHashes),
      ].sort(compareCanonicalStrings),
      authorizingManifestHashes: [
        ...new Set(input.authorizingManifestHashes),
      ].sort(compareCanonicalStrings),
      contentKeyEpoch: input.successorEpoch,
      contentKeyCommitment,
      predecessorBridgeHash:
        await computeDocumentContentKeyPredecessorBridgeHash(predecessorBridge),
      sealedKeyringHash:
        await computeDocumentContentKeyKeyringHash(sealedKeyring),
      signerUserId: input.author.signerUserId,
      signerDeviceId: input.author.signerDeviceId,
      signerKeyFingerprint: input.author.signerKeyFingerprint,
      signedAt: input.signedAt,
    },
    input.author.signerPrivateKey,
  );
  return {
    contentKeyCommitment,
    predecessorBridge,
    sealedKeyring,
    signedBundle,
  };
}
