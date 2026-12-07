import {
  type ContainerKeyingServiceClient,
  KeyingVerificationCode as CoreCode,
  KeyingErrorKind,
} from "@tearleads/core";
import { bytesToHex } from "../../primitives/hex";
import {
  type ArtifactJson,
  encodeArtifactJson,
  type KeyingArtifactBound,
  MAX_KEYING_ARTIFACT_JSON_LENGTH,
} from "../core/artifactJson";
import {
  normalizeAccessEventType,
  normalizeAccessObjectKind,
  normalizeManagedPrincipalKind,
  throwVerification,
} from "../core/shared";
import {
  type KeyingVerificationCode,
  KeyingVerificationError,
} from "../core/verificationError";
import type { ReferencedPrincipalHead } from "../principalPolicy/principalPolicyTypes";
import type { UnsignedAccessEvent } from "./accessEventTypes";

/*
 * How the access verifiers' arguments and answers cross into and out of
 * `@tearleads/core`. Nothing here judges an artifact: an untrusted value
 * crosses as it is, and a value another verifier accepted crosses as what the
 * TypeScript compared it by.
 */

type Client = ContainerKeyingServiceClient;
type VerifyManifestRequest = NonNullable<
  Parameters<Client["verifyAccessManifest"]>[0]
>;

/** A value of evidence as it crosses: `CitedText` of `@tearleads/core`. */
export type CitedTextInit = NonNullable<
  VerifyManifestRequest["expectedManifestHash"]
>;
/** How an access manifest crosses: `AccessManifestSource`. */
export type AccessManifestSourceInit = NonNullable<
  VerifyManifestRequest["source"]
>;
type CheckpointPathInit = NonNullable<VerifyManifestRequest["checkpoint"]>;
/** One verified manifest of a checkpoint path: `AccessManifestLink`. */
export type AccessManifestLinkInit = NonNullable<
  CheckpointPathInit["predecessors"]
>[number];
/** A refusal as it crosses: `KeyingRefusal`. */
type KeyingRefusalInit = Extract<
  AccessManifestSourceInit["userDeviceHeadsSource"],
  { case: "userDeviceHeadsRefusal" }
>["value"];

type EventValue = NonNullable<
  Extract<
    ReturnType<Client["accessEventSigningInput"]>["outcome"],
    { case: "value" }
  >["value"]["event"]
>;
type PrincipalHeadValue = Extract<
  ReturnType<Client["normalizeReferencedPrincipalHead"]>["outcome"],
  { case: "value" }
>["value"];

const SHA256_DIGEST_BYTES = 32;

/** A digest `@tearleads/core` answered with, in lowercase hex. */
export function hashHex(digest: Uint8Array): string {
  if (digest.byteLength !== SHA256_DIGEST_BYTES) {
    throw new Error("@tearleads/core answered with a digest of the wrong size");
  }
  return bytesToHex(digest);
}

/** What the core left out of an answer it must hold. */
export function required<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new Error("@tearleads/core answered without a value it must hold");
  }
  return value;
}

/**
 * A value of trusted evidence as the core compares it: a well-formed string,
 * `null`, or neither, which equals nothing an artifact holds. A string with a
 * lone surrogate is neither: no accepted artifact holds one.
 */
export function citedText(value: unknown): CitedTextInit {
  if (value === null) {
    return { value: { case: "null", value: true } };
  }
  return typeof value === "string" && value.isWellFormed()
    ? { value: { case: "text", value } }
    : {};
}

/** An epoch of trusted evidence: unset for a value that is no number. */
export function citedNumber(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

/** Thrown inside this module for an artifact too long to cross whole. */
class TooLongToCross extends Error {}

const WHOLE_BOUND: KeyingArtifactBound = {
  maxLength: MAX_KEYING_ARTIFACT_JSON_LENGTH,
  refuseOversize: () => {
    throw new TooLongToCross();
  },
};

/**
 * `value` as the artifact it crosses as, or null if it is too long to cross
 * whole. Its caller then sends it in parts.
 */
export function encodeIfItFits(value: unknown): ArtifactJson | null {
  try {
    return encodeArtifactJson(value, WHOLE_BOUND);
  } catch (error) {
    if (error instanceof TooLongToCross) return null;
    throw error;
  }
}

/** What an artifact counts toward a bound: its text and what its notes carry. */
export function crossingLength({ json, notes }: ArtifactJson): number {
  let length = json.length;
  for (const { path, utf16 } of notes) {
    for (const segment of path) length += segment.length;
    length += (utf16?.byteLength ?? 0) / 2;
  }
  return length;
}

/** Whether two artifacts of one request are together no longer than one. */
export function fitTogether(left: ArtifactJson, right: ArtifactJson): boolean {
  return (
    crossingLength(left) + crossingLength(right) <=
    MAX_KEYING_ARTIFACT_JSON_LENGTH
  );
}

/**
 * The bound of an artifact that holds a list no `@tearleads/validators` limit
 * caps: the longest any keying request carries. `label` names the artifact
 * in the refusal of a longer one.
 */
export function listArtifactBound(label: string): KeyingArtifactBound {
  return {
    maxLength: MAX_KEYING_ARTIFACT_JSON_LENGTH,
    refuseOversize: () =>
      throwVerification(
        "invalid_shape",
        `${label} is larger than a keying request carries`,
      ),
  };
}

const CORE_CODES: Record<KeyingVerificationCode, CoreCode> = {
  duplicate_entry: CoreCode.DUPLICATE_ENTRY,
  equivocation: CoreCode.EQUIVOCATION,
  hash_mismatch: CoreCode.HASH_MISMATCH,
  invalid_domain: CoreCode.INVALID_DOMAIN,
  invalid_shape: CoreCode.INVALID_SHAPE,
  key_epoch_reuse: CoreCode.KEY_EPOCH_REUSE,
  missing_dependency: CoreCode.MISSING_DEPENDENCY,
  object_mismatch: CoreCode.OBJECT_MISMATCH,
  rollback: CoreCode.ROLLBACK,
  signature_mismatch: CoreCode.SIGNATURE_MISMATCH,
  signer_mismatch: CoreCode.SIGNER_MISMATCH,
  stale_predecessor: CoreCode.STALE_PREDECESSOR,
  unauthorized: CoreCode.UNAUTHORIZED,
};

/**
 * A refusal a TypeScript verifier threw, for the core to answer with where
 * its own verifier reaches that step. Anything else it threw is rethrown.
 */
export function refusalOf(error: unknown): KeyingRefusalInit {
  if (!(error instanceof KeyingVerificationError)) {
    throw error;
  }
  return {
    kind: KeyingErrorKind.VERIFICATION,
    code: CORE_CODES[error.code],
    message: error.message.toWellFormed(),
  };
}

/** A referenced principal head the core normalized. */
export function principalHeadFromValue(
  value: PrincipalHeadValue,
): ReferencedPrincipalHead {
  return {
    principalType: normalizeManagedPrincipalKind(
      value.principalType,
      "referenced principal head",
    ),
    principalId: value.principalId,
    version: value.version,
    keyEpoch: value.keyEpoch,
    stateHash: value.stateHash,
    keyFingerprint: value.keyFingerprint,
  };
}

/** An access event the core normalized, without its signature. */
export function unsignedEventFromValue(value: EventValue): UnsignedAccessEvent {
  return {
    version: 1,
    eventId: value.eventId,
    eventType: normalizeAccessEventType(value.eventType, "access event"),
    objectKind: normalizeAccessObjectKind(value.objectKind, "access event"),
    objectId: value.objectId,
    organizationId: value.organizationId,
    previousManifestHash: value.previousManifestHash ?? null,
    dependencyManifestHashes: value.dependencyManifestHashes,
    bodyHash: value.bodyHash,
    signerUserId: value.signerUserId,
    signerDeviceId: value.signerDeviceId,
    signerKeyFingerprint: value.signerKeyFingerprint,
    signedAt: value.signedAt,
  };
}

/**
 * A local checkpoint as it crosses, whatever value its caller holds. The
 * core reads a checkpoint that is not truthy as no checkpoint, and an
 * artifact cannot tell an infinity, which is truthy, from the number that is
 * not one, which is not. So an infinity crosses as another truthy number,
 * which is refused as it is: as a checkpoint that is no object.
 */
export function checkpointToCross(localCheckpoint: unknown): unknown {
  return localCheckpoint === Number.POSITIVE_INFINITY ||
    localCheckpoint === Number.NEGATIVE_INFINITY
    ? 1
    : localCheckpoint;
}
