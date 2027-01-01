import {
  type KeyingVerificationCode,
  serializeKeyingCanonicalJson,
} from "@tearleads/crypto";
import { computeRfc6962LeafHash } from "@tearleads/crypto/transparency";
import {
  buildCanonicalLeafPayloadObject,
  type CanonicalTransparencyLeaf,
  deriveTransparencyLeafObjectKey,
  isTerminalTransparencyLeafKind,
  type PreparedTransparencyLeaf,
  type TransparencyLeafParseResult,
  transparencyLeafCommitmentHash,
  transparencyLeafPrevHash,
  transparencyLeafScope,
} from "./leafTypes";

const HEX_DIGEST_REGEX = /^[0-9a-f]{64}$/u;
const TRANSPARENCY_LEAF_FRAME_PREFIX =
  '{"domain":"tearleads.keying.transparency-leaf","payload":';

type LeafOf<K extends CanonicalTransparencyLeaf["leafKind"]> = Extract<
  CanonicalTransparencyLeaf,
  { readonly leafKind: K }
>;

function fail(
  code: KeyingVerificationCode,
  reason: string,
): TransparencyLeafParseResult {
  return { code, ok: false, reason };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isKeySegment(value: unknown): value is string {
  return isNonEmptyString(value) && !value.includes(":");
}

function isHexDigest(value: unknown): value is string {
  return typeof value === "string" && HEX_DIGEST_REGEX.test(value);
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function validateCounterPrevHash(
  counter: number,
  prevHash: string | null,
  counterLabel: string,
  prevLabel: string,
): TransparencyLeafParseResult | null {
  if (!isPositiveSafeInt(counter)) {
    return fail(
      "invalid_shape",
      `${counterLabel} must be a positive safe integer`,
    );
  }
  if (counter === 1) {
    return prevHash === null
      ? null
      : fail(
          "invalid_shape",
          `${prevLabel} must be null when ${counterLabel} is 1`,
        );
  }
  if (prevHash === null) {
    return fail(
      "invalid_shape",
      `${prevLabel} must be present when ${counterLabel} is greater than 1`,
    );
  }
  return isHexDigest(prevHash)
    ? null
    : fail(
        "hash_mismatch",
        `${prevLabel} must be a 64-character lowercase hex hash`,
      );
}

function validateRootIdentityPop(
  leaf: LeafOf<"root_identity_pop">,
): TransparencyLeafParseResult | null {
  if (!isKeySegment(leaf.userId)) {
    return fail("invalid_shape", "root_identity_pop.userId is invalid");
  }
  const digests = [
    leaf.rootSigningKeyFingerprint,
    leaf.rootRecoveryKeyFingerprint,
    leaf.identityBundleFingerprint,
    leaf.statementHash,
  ];
  return digests.every(isHexDigest)
    ? null
    : fail("hash_mismatch", "root_identity_pop digest field is invalid");
}

function validateScopedCounterLeaf(input: {
  readonly counter: number;
  readonly counterField: string;
  readonly digests: readonly string[];
  readonly kindLabel: string;
  readonly prevHash: string | null;
  readonly segments: readonly string[];
}): TransparencyLeafParseResult | null {
  if (!input.segments.every(isKeySegment)) {
    return fail("invalid_shape", `${input.kindLabel} key segment is invalid`);
  }
  const counterErr = validateCounterPrevHash(
    input.counter,
    input.prevHash,
    `${input.kindLabel}.${input.counterField}`,
    `${input.kindLabel}.prevHash`,
  );
  if (counterErr) return counterErr;
  return input.digests.every(isHexDigest)
    ? null
    : fail("hash_mismatch", `${input.kindLabel} digest field is invalid`);
}

function validateKeyedCounterLeaf(input: {
  readonly counter: number;
  readonly counterField: string;
  readonly digests: readonly string[];
  readonly keyEpoch: number;
  readonly kindLabel: string;
  readonly prevHash: string | null;
  readonly segments: readonly string[];
}): TransparencyLeafParseResult | null {
  const baseErr = validateScopedCounterLeaf(input);
  if (baseErr) return baseErr;
  return isPositiveSafeInt(input.keyEpoch) && input.keyEpoch <= input.counter
    ? null
    : fail("invalid_shape", `${input.kindLabel}.keyEpoch is invalid`);
}

function validateUserDeviceStateHead(
  leaf: LeafOf<"user_device_state_head">,
): TransparencyLeafParseResult | null {
  return validateKeyedCounterLeaf({
    counter: leaf.deviceStateVersion,
    counterField: "deviceStateVersion",
    digests: [leaf.stateHash, leaf.userEncryptionKeyFingerprint],
    keyEpoch: leaf.keyEpoch,
    kindLabel: "user_device_state_head",
    prevHash: leaf.prevHash,
    segments: [leaf.userId],
  });
}

function validatePrincipalPolicyHead(
  leaf: LeafOf<"principal_policy_head">,
): TransparencyLeafParseResult | null {
  if (leaf.principalType !== "organization" && leaf.principalType !== "group") {
    return fail(
      "invalid_domain",
      "principal_policy_head.principalType is unsupported",
    );
  }
  if (
    leaf.principalType === "organization" &&
    leaf.organizationId !== leaf.principalId
  ) {
    return fail(
      "object_mismatch",
      "principal_policy_head.organizationId must equal principalId for organization principals",
    );
  }
  return validateKeyedCounterLeaf({
    counter: leaf.policyVersion,
    counterField: "policyVersion",
    digests: [leaf.stateHash, leaf.keyFingerprint],
    keyEpoch: leaf.keyEpoch,
    kindLabel: "principal_policy_head",
    prevHash: leaf.prevHash,
    segments: [leaf.organizationId, leaf.principalId],
  });
}

function validateAccessManifestHead(
  leaf: LeafOf<"access_manifest_head">,
): TransparencyLeafParseResult | null {
  if (leaf.objectKind !== "container" && leaf.objectKind !== "document") {
    return fail(
      "invalid_domain",
      "access_manifest_head.objectKind is unsupported",
    );
  }
  return validateScopedCounterLeaf({
    counter: leaf.epoch,
    counterField: "epoch",
    digests: [leaf.manifestHash],
    kindLabel: "access_manifest_head",
    prevHash: leaf.prevHash,
    segments: [leaf.organizationId, leaf.objectId],
  });
}

function validateDocumentContentKeyBundle(
  leaf: LeafOf<"document_content_key_bundle">,
): TransparencyLeafParseResult | null {
  return validateScopedCounterLeaf({
    counter: leaf.contentKeyEpoch,
    counterField: "contentKeyEpoch",
    digests: [
      leaf.bundleHash,
      leaf.linkSetManifestHash,
      leaf.contentKeyCommitment,
    ],
    kindLabel: "document_content_key_bundle",
    prevHash: leaf.prevHash,
    segments: [leaf.organizationId, leaf.documentId],
  });
}

function validateAttachmentBindingEvent(
  leaf: LeafOf<"attachment_binding_event">,
): TransparencyLeafParseResult | null {
  const validIds =
    isKeySegment(leaf.organizationId) &&
    isKeySegment(leaf.documentId) &&
    isNonEmptyString(leaf.blobId) &&
    isNonEmptyString(leaf.bindingId);
  if (!validIds) {
    return fail(
      "invalid_shape",
      "attachment_binding_event identifier is invalid",
    );
  }
  if (
    leaf.eventType !== "attachment.bind" &&
    leaf.eventType !== "attachment.detach"
  ) {
    return fail(
      "invalid_domain",
      "attachment_binding_event.eventType is unsupported",
    );
  }
  const validDigests =
    isHexDigest(leaf.slotIdHash) &&
    isHexDigest(leaf.eventHash) &&
    isHexDigest(leaf.documentManifestHash) &&
    (leaf.prevHash === null || isHexDigest(leaf.prevHash));
  if (!validDigests) {
    return fail(
      "hash_mismatch",
      "attachment_binding_event digest field is invalid",
    );
  }
  if (
    leaf.previousBindingId !== null &&
    (!isNonEmptyString(leaf.previousBindingId) ||
      leaf.previousBindingId === leaf.bindingId)
  ) {
    return fail(
      "invalid_shape",
      "attachment_binding_event.previousBindingId is invalid",
    );
  }
  if (
    leaf.eventType === "attachment.detach" &&
    (leaf.prevHash === null || leaf.previousBindingId !== null)
  ) {
    return fail(
      "invalid_shape",
      "attachment.detach requires non-null prevHash and null previousBindingId",
    );
  }
  if (
    leaf.eventType === "attachment.bind" &&
    leaf.prevHash === null &&
    leaf.previousBindingId !== null
  ) {
    return fail(
      "invalid_shape",
      "initial attachment.bind must set previousBindingId to null",
    );
  }
  return null;
}

function validatePurgeProof(
  leaf: LeafOf<"purge_proof">,
): TransparencyLeafParseResult | null {
  if (leaf.objectKind !== "container" && leaf.objectKind !== "document") {
    return fail("invalid_domain", "purge_proof.objectKind is unsupported");
  }
  if (!isKeySegment(leaf.organizationId) || !isKeySegment(leaf.objectId)) {
    return fail("invalid_shape", "purge_proof key segment is invalid");
  }
  if (!isHexDigest(leaf.prevHash) || !isHexDigest(leaf.eventHash)) {
    return fail("hash_mismatch", "purge_proof digest field is invalid");
  }
  if (leaf.objectKind === "container" && leaf.sourceContainerId !== null) {
    return fail(
      "invalid_shape",
      "purge_proof.sourceContainerId must be null when objectKind is container",
    );
  }
  if (
    leaf.sourceContainerId !== null &&
    !isKeySegment(leaf.sourceContainerId)
  ) {
    return fail("invalid_shape", "purge_proof.sourceContainerId is invalid");
  }
  return null;
}

function validateDocumentContentHead(
  leaf: LeafOf<"document_content_head">,
): TransparencyLeafParseResult | null {
  if (
    !isKeySegment(leaf.organizationId) ||
    !isKeySegment(leaf.documentId) ||
    !isPositiveSafeInt(leaf.sequence)
  ) {
    return fail("invalid_shape", "document_content_head field is invalid");
  }
  const validDigests =
    (leaf.prevHash === null || isHexDigest(leaf.prevHash)) &&
    isHexDigest(leaf.writeHeaderHash) &&
    isHexDigest(leaf.committedVersionVectorHash);
  return validDigests
    ? null
    : fail("hash_mismatch", "document_content_head digest field is invalid");
}

export function validateCanonicalLeaf(
  leaf: CanonicalTransparencyLeaf,
): TransparencyLeafParseResult | null {
  switch (leaf.leafKind) {
    case "root_identity_pop":
      return validateRootIdentityPop(leaf);
    case "user_device_state_head":
      return validateUserDeviceStateHead(leaf);
    case "principal_policy_head":
      return validatePrincipalPolicyHead(leaf);
    case "access_manifest_head":
      return validateAccessManifestHead(leaf);
    case "document_content_key_bundle":
      return validateDocumentContentKeyBundle(leaf);
    case "attachment_binding_event":
      return validateAttachmentBindingEvent(leaf);
    case "purge_proof":
      return validatePurgeProof(leaf);
    case "document_content_head":
      return validateDocumentContentHead(leaf);
  }
}

/**
 * Wraps already-canonical leaf payload JSON in the domain frame
 * `{"domain":"tearleads.keying.transparency-leaf","payload":...}` matching
 * `tearleads-core::transparency::TransparencyLeaf::canonical_frame_bytes`.
 */
export function frameCanonicalTransparencyLeafJson(
  canonicalLeafJson: string,
): string {
  return `${TRANSPARENCY_LEAF_FRAME_PREFIX}${canonicalLeafJson}}`;
}

/**
 * Computes `SHA-256(0x00 || canonicalLeafFrameBytes)` via the Rust core.
 */
export function computeTransparencyLeafHashFromCanonicalJson(
  canonicalLeafJson: string,
): Promise<string> {
  return computeRfc6962LeafHash(
    frameCanonicalTransparencyLeafJson(canonicalLeafJson),
  );
}

/**
 * Validates `leaf`, serializes its canonical UTF-8 JSON payload, and computes
 * its RFC 6962 leaf hash and derived indexing columns.
 */
export async function prepareCanonicalTransparencyLeaf(
  leaf: CanonicalTransparencyLeaf,
): Promise<PreparedTransparencyLeaf> {
  const err = validateCanonicalLeaf(leaf);
  if (err && !err.ok) {
    throw new Error(`${err.code}: ${err.reason}`);
  }
  const canonicalLeafJson = serializeKeyingCanonicalJson(
    buildCanonicalLeafPayloadObject(leaf),
  );
  const leafHash =
    await computeTransparencyLeafHashFromCanonicalJson(canonicalLeafJson);
  const scope = transparencyLeafScope(leaf);
  return {
    canonicalLeafJson,
    isTerminal: isTerminalTransparencyLeafKind(leaf.leafKind),
    leaf,
    leafHash,
    leafKind: leaf.leafKind,
    lineageHash: transparencyLeafCommitmentHash(leaf),
    objectKey: deriveTransparencyLeafObjectKey(leaf),
    organizationId: scope.organizationId,
    prevHash: transparencyLeafPrevHash(leaf),
    userId: scope.userId,
  };
}
