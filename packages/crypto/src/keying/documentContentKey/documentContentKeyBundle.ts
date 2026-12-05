import { bytesToBase64 } from "@tearleads/encoding";
import {
  MAX_DOCUMENT_CONTENT_KEY_EPOCH,
  MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS,
  MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS,
} from "@tearleads/validators/util";
import { compareCanonicalStrings } from "../../primitives/canonicalOrdering";
import { toFingerprint } from "../../primitives/fingerprint";
import { sign } from "../../signing/sign";
import { decodeCanonicalSignature, verify } from "../../signing/verify";
import {
  computeKeyingDomainHash,
  encodeDomainPayload,
} from "../core/canonical";
import type { KeyingCanonicalPayload } from "../core/canonicalJsonTypes";
import {
  assertExactKeys,
  readHashArray,
  readHashString,
  readNullableHashString,
  readPositiveInteger,
  readSignedAt,
  readString,
  readVersion,
  runVerifier,
  throwVerification,
} from "../core/shared";
import { readBundleSignerDeviceId } from "../core/signedName";
import type { KeyingVerificationResult } from "../core/verificationError";
import { assertDocumentContentKeyBundleArtifacts } from "./documentContentKeyBundleArtifacts";
import {
  type DocumentContentKeyKeyring,
  type DocumentContentKeyPredecessorBridge,
  makeVerifiedDocumentContentKeyBundle,
  type SignedDocumentContentKeyBundle,
  type UnsignedDocumentContentKeyBundle,
  type VerifiedDocumentContentKeyBundle,
} from "./documentContentKeyTypes";

const LABEL = "document content-key bundle";

function readCanonicalManifestHashList(
  value: unknown,
  field: string,
  maxLength: number,
  maxLengthName: string,
): string[] {
  if (!Array.isArray(value)) {
    throwVerification("invalid_shape", `${LABEL}.${field} must be an array`);
  }
  if (value.length === 0) {
    throwVerification(
      "missing_dependency",
      `${LABEL}.${field} must include at least one manifest hash`,
    );
  }
  if (value.length > maxLength) {
    throwVerification(
      "invalid_shape",
      `${LABEL}.${field} exceeds ${maxLengthName}`,
    );
  }
  const hashes = readHashArray(value, `${LABEL}.${field}`);
  const canonical = [...new Set(hashes)].sort(compareCanonicalStrings);
  if (hashes.length !== canonical.length) {
    throwVerification(
      "duplicate_entry",
      `${LABEL}.${field} contains a duplicate manifest hash`,
    );
  }
  if (hashes.some((hash, index) => hash !== canonical[index])) {
    throwVerification(
      "invalid_shape",
      `${LABEL}.${field} must be canonically sorted`,
    );
  }
  return hashes;
}

function readOpeningContainerManifestHashes(value: unknown): string[] {
  return readCanonicalManifestHashList(
    value,
    "openingContainerManifestHashes",
    MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS,
    "MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS",
  );
}

function readAuthorizingManifestHashes(value: unknown): string[] {
  return readCanonicalManifestHashList(
    value,
    "authorizingManifestHashes",
    MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS,
    "MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS",
  );
}

function assertEpochArtifactBindings(
  bundle: Pick<
    UnsignedDocumentContentKeyBundle,
    "contentKeyEpoch" | "predecessorBridgeHash" | "sealedKeyringHash"
  >,
): void {
  if (bundle.contentKeyEpoch > MAX_DOCUMENT_CONTENT_KEY_EPOCH) {
    throwVerification(
      "invalid_shape",
      `${LABEL} contentKeyEpoch exceeds MAX_DOCUMENT_CONTENT_KEY_EPOCH`,
    );
  }
  if (bundle.contentKeyEpoch === 1) {
    if (
      bundle.predecessorBridgeHash !== null ||
      bundle.sealedKeyringHash !== null
    ) {
      throwVerification(
        "invalid_shape",
        `${LABEL} at epoch 1 must not carry a predecessor bridge or sealed keyring`,
      );
    }
    return;
  }
  if (
    bundle.predecessorBridgeHash === null ||
    bundle.sealedKeyringHash === null
  ) {
    throwVerification(
      "missing_dependency",
      `${LABEL} past epoch 1 requires both predecessorBridgeHash and sealedKeyringHash`,
    );
  }
}

export function normalizeUnsignedDocumentContentKeyBundle(
  value: unknown,
): UnsignedDocumentContentKeyBundle {
  const record = assertExactKeys(
    value,
    [
      "authorizingManifestHashes",
      "contentKeyCommitment",
      "contentKeyEpoch",
      "documentId",
      "linkSetManifestHash",
      "openingContainerManifestHashes",
      "organizationId",
      "predecessorBridgeHash",
      "sealedKeyringHash",
      "signedAt",
      "signerDeviceId",
      "signerKeyFingerprint",
      "signerUserId",
      "version",
    ],
    LABEL,
  );
  const bundle: UnsignedDocumentContentKeyBundle = {
    version: readVersion(record, LABEL),
    documentId: readString(record, "documentId", LABEL),
    organizationId: readString(record, "organizationId", LABEL),
    linkSetManifestHash: readHashString(record, "linkSetManifestHash", LABEL),
    openingContainerManifestHashes: readOpeningContainerManifestHashes(
      record.openingContainerManifestHashes,
    ),
    authorizingManifestHashes: readAuthorizingManifestHashes(
      record.authorizingManifestHashes,
    ),
    contentKeyEpoch: readPositiveInteger(record, "contentKeyEpoch", LABEL),
    contentKeyCommitment: readHashString(record, "contentKeyCommitment", LABEL),
    predecessorBridgeHash: readNullableHashString(
      record,
      "predecessorBridgeHash",
      LABEL,
    ),
    sealedKeyringHash: readNullableHashString(
      record,
      "sealedKeyringHash",
      LABEL,
    ),
    signerUserId: readString(record, "signerUserId", LABEL),
    signerDeviceId: readBundleSignerDeviceId(record),
    signerKeyFingerprint: readHashString(record, "signerKeyFingerprint", LABEL),
    signedAt: readSignedAt(record, "signedAt", LABEL),
  };
  assertEpochArtifactBindings(bundle);
  return bundle;
}

export function normalizeSignedDocumentContentKeyBundle(
  value: unknown,
): SignedDocumentContentKeyBundle {
  const record = assertExactKeys(
    value,
    [
      "authorizingManifestHashes",
      "contentKeyCommitment",
      "contentKeyEpoch",
      "documentId",
      "linkSetManifestHash",
      "openingContainerManifestHashes",
      "organizationId",
      "predecessorBridgeHash",
      "sealedKeyringHash",
      "signature",
      "signedAt",
      "signerDeviceId",
      "signerKeyFingerprint",
      "signerUserId",
      "version",
    ],
    LABEL,
  );
  const unsigned = normalizeUnsignedDocumentContentKeyBundle({
    version: record.version,
    documentId: record.documentId,
    organizationId: record.organizationId,
    linkSetManifestHash: record.linkSetManifestHash,
    openingContainerManifestHashes: record.openingContainerManifestHashes,
    authorizingManifestHashes: record.authorizingManifestHashes,
    contentKeyEpoch: record.contentKeyEpoch,
    contentKeyCommitment: record.contentKeyCommitment,
    predecessorBridgeHash: record.predecessorBridgeHash,
    sealedKeyringHash: record.sealedKeyringHash,
    signerUserId: record.signerUserId,
    signerDeviceId: record.signerDeviceId,
    signerKeyFingerprint: record.signerKeyFingerprint,
    signedAt: record.signedAt,
  });
  return {
    ...unsigned,
    signature: readString(record, "signature", LABEL),
  };
}

function toUnsignedBundle(
  bundle: SignedDocumentContentKeyBundle,
): UnsignedDocumentContentKeyBundle {
  return {
    version: bundle.version,
    documentId: bundle.documentId,
    organizationId: bundle.organizationId,
    linkSetManifestHash: bundle.linkSetManifestHash,
    openingContainerManifestHashes: bundle.openingContainerManifestHashes,
    authorizingManifestHashes: bundle.authorizingManifestHashes,
    contentKeyEpoch: bundle.contentKeyEpoch,
    contentKeyCommitment: bundle.contentKeyCommitment,
    predecessorBridgeHash: bundle.predecessorBridgeHash,
    sealedKeyringHash: bundle.sealedKeyringHash,
    signerUserId: bundle.signerUserId,
    signerDeviceId: bundle.signerDeviceId,
    signerKeyFingerprint: bundle.signerKeyFingerprint,
    signedAt: bundle.signedAt,
  };
}

function bundleSigningBytes(
  bundle: UnsignedDocumentContentKeyBundle,
): Uint8Array {
  const payload: KeyingCanonicalPayload<UnsignedDocumentContentKeyBundle> =
    normalizeUnsignedDocumentContentKeyBundle(bundle);
  return encodeDomainPayload(
    "tearleads.keying.document-content-key-bundle-signing",
    payload,
  );
}

export async function computeDocumentContentKeyBundleHash(
  bundle: SignedDocumentContentKeyBundle,
): Promise<string> {
  const payload: KeyingCanonicalPayload<SignedDocumentContentKeyBundle> =
    normalizeSignedDocumentContentKeyBundle(bundle);
  return computeKeyingDomainHash(
    "tearleads.keying.document-content-key-bundle",
    payload,
  );
}

export function signDocumentContentKeyBundle(
  bundle: UnsignedDocumentContentKeyBundle,
  signingPrivateKey: Uint8Array,
): SignedDocumentContentKeyBundle {
  const normalized = normalizeUnsignedDocumentContentKeyBundle(bundle);
  const signature = sign(bundleSigningBytes(normalized), signingPrivateKey);
  return {
    ...normalized,
    signature: bytesToBase64(signature),
  };
}

export interface VerifyDocumentContentKeyBundleInput {
  readonly bundle: SignedDocumentContentKeyBundle;
  readonly signerPublicKey: Uint8Array;
  readonly expectedDocumentId: string;
  readonly expectedOrganizationId: string;
  readonly expectedContentKeyEpoch: number;
  readonly expectedContentKeyCommitment: string;
  readonly expectedLinkSetManifestHash?: string | undefined;
  readonly expectedOpeningContainerManifestHashes?:
    | readonly string[]
    | undefined;
  readonly expectedAuthorizingManifestHashes?: readonly string[] | undefined;
  readonly expectedPredecessorCommitment?: string | null | undefined;
  readonly expectedSignerUserId?: string | undefined;
  readonly expectedSignerDeviceId?: string | undefined;
  readonly predecessorBridge: DocumentContentKeyPredecessorBridge | null;
  readonly requireSealedKeyring?: boolean | undefined;
  readonly sealedKeyring: DocumentContentKeyKeyring | null;
}

function assertExpectedHashListMatches(input: {
  readonly actual: readonly string[];
  readonly expected: readonly string[] | undefined;
  readonly message: string;
}): void {
  if (input.expected === undefined) return;
  const normalized = [...new Set(input.expected)].sort(compareCanonicalStrings);
  if (
    normalized.length !== input.actual.length ||
    normalized.some((hash, index) => hash !== input.actual[index])
  ) {
    throwVerification("hash_mismatch", input.message);
  }
}

function assertExpectedSignerBindings(
  bundle: SignedDocumentContentKeyBundle,
  input: VerifyDocumentContentKeyBundleInput,
): void {
  if (
    input.expectedSignerUserId !== undefined &&
    bundle.signerUserId !== input.expectedSignerUserId
  ) {
    throwVerification(
      "signer_mismatch",
      `${LABEL} signerUserId does not match expected user`,
    );
  }
  if (
    input.expectedSignerDeviceId !== undefined &&
    bundle.signerDeviceId !== input.expectedSignerDeviceId
  ) {
    throwVerification(
      "signer_mismatch",
      `${LABEL} signerDeviceId does not match expected device`,
    );
  }
}

function assertExpectedBundleBindings(
  bundle: SignedDocumentContentKeyBundle,
  input: VerifyDocumentContentKeyBundleInput,
): void {
  if (bundle.documentId !== input.expectedDocumentId) {
    throwVerification(
      "object_mismatch",
      `${LABEL} documentId does not match expected document`,
    );
  }
  if (bundle.organizationId !== input.expectedOrganizationId) {
    throwVerification(
      "object_mismatch",
      `${LABEL} organizationId does not match expected organization`,
    );
  }
  if (bundle.contentKeyEpoch < input.expectedContentKeyEpoch) {
    throwVerification(
      "rollback",
      `${LABEL} contentKeyEpoch regresses behind expected epoch`,
    );
  }
  if (bundle.contentKeyEpoch !== input.expectedContentKeyEpoch) {
    throwVerification(
      "object_mismatch",
      `${LABEL} contentKeyEpoch does not match expected epoch`,
    );
  }
  if (bundle.contentKeyCommitment !== input.expectedContentKeyCommitment) {
    throwVerification(
      "hash_mismatch",
      `${LABEL} contentKeyCommitment does not match expected epoch commitment`,
    );
  }
  if (
    input.expectedLinkSetManifestHash !== undefined &&
    bundle.linkSetManifestHash !== input.expectedLinkSetManifestHash
  ) {
    throwVerification(
      "hash_mismatch",
      `${LABEL} linkSetManifestHash does not match expected manifest`,
    );
  }
  assertExpectedHashListMatches({
    actual: bundle.openingContainerManifestHashes,
    expected: input.expectedOpeningContainerManifestHashes,
    message: `${LABEL} openingContainerManifestHashes do not match expected container manifests`,
  });
  assertExpectedHashListMatches({
    actual: bundle.authorizingManifestHashes,
    expected: input.expectedAuthorizingManifestHashes,
    message: `${LABEL} authorizingManifestHashes do not match expected authorizing container manifests`,
  });
  assertExpectedSignerBindings(bundle, input);
}

export async function verifyDocumentContentKeyBundle(
  input: VerifyDocumentContentKeyBundleInput,
): Promise<KeyingVerificationResult<VerifiedDocumentContentKeyBundle>> {
  return runVerifier(async () => {
    const bundle = normalizeSignedDocumentContentKeyBundle(input.bundle);
    const signerKeyFingerprint = await toFingerprint(input.signerPublicKey);
    if (signerKeyFingerprint !== bundle.signerKeyFingerprint) {
      throwVerification(
        "signer_mismatch",
        `${LABEL} signer fingerprint does not match signer public key`,
      );
    }
    assertExpectedBundleBindings(bundle, input);
    const signature = decodeCanonicalSignature(bundle.signature);
    if (!signature) {
      throwVerification("signature_mismatch", `${LABEL} signature is invalid`);
    }
    if (
      !verify(
        signature,
        bundleSigningBytes(toUnsignedBundle(bundle)),
        input.signerPublicKey,
      )
    ) {
      throwVerification(
        "signature_mismatch",
        `${LABEL} signature verification failed`,
      );
    }
    await assertDocumentContentKeyBundleArtifacts(bundle, input);
    return makeVerifiedDocumentContentKeyBundle({
      bundle,
      bundleHash: await computeDocumentContentKeyBundleHash(bundle),
    });
  });
}
