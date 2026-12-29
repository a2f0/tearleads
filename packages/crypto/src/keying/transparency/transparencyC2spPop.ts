import type { KeyingRefusal } from "@tearleads/core";
import { bytesToHex } from "../../primitives/hex";
import { throwCoreRefusal } from "../core/coreRefusal";
import { runVerifier } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import { transparencyClient } from "./transparencyClient";
import {
  packDigest,
  unpackDigest,
  unpackSafeNonNegativeInteger,
  wireFixedBytes,
  wireSafeNonNegativeInteger,
  wireWellFormedString,
} from "./transparencyWire";

const ED25519_KEY_BYTES = 32;
const C2SP_KEY_ID_BYTES = 4;
const ED25519_SIGNATURE_BYTES = 64;

export interface SignRootIdentityPopInput {
  readonly userId: string;
  readonly identityTrustDomain: string;
  readonly rootSigningPublicKey: Uint8Array;
  readonly rootSigningSecretKey: Uint8Array;
  readonly rootRecoveryPublicKey: Uint8Array;
  readonly signedAt: string;
  readonly randomness?: Uint8Array;
  readonly deterministic?: boolean;
}

export interface SignedRootIdentityPopResult {
  readonly signedJson: string;
  readonly statementHash: string;
  readonly leafFrameJson: string;
  readonly rfc6962LeafHash: string;
}

export interface VerifyRootIdentityPopInput {
  readonly signedJson: string;
  readonly rootSigningPublicKey: Uint8Array;
  readonly rootRecoveryPublicKey: Uint8Array;
  readonly expectedIdentityTrustDomain: string;
  readonly expectedUserId?: string;
}

export interface VerifiedRootIdentityPop
  extends Omit<SignedRootIdentityPopResult, "signedJson"> {
  readonly userId: string;
  readonly identityTrustDomain: string;
  readonly rootSigningKeyFingerprint: string;
  readonly rootRecoveryKeyFingerprint: string;
  readonly identityBundleFingerprint: string;
  readonly signedAt: string;
}

export interface SignTransparencyCheckpointInput {
  readonly logId: string;
  readonly treeSize: number;
  readonly logRoot: string;
  readonly mapRoot?: string;
  readonly issuedAt: string;
  readonly logMlDsa87PublicKey: Uint8Array;
  readonly logMlDsa87SecretKey: Uint8Array;
  readonly randomness?: Uint8Array;
  readonly deterministic?: boolean;
  readonly c2spEd25519Seed?: Uint8Array;
}

export interface SignedTransparencyCheckpointResult {
  readonly checkpointJson: string;
  readonly c2spNoteBody: string;
  readonly c2spSignedNote?: string;
}

export interface VerifyTransparencyCheckpointInput {
  readonly checkpointJson: string;
  readonly logMlDsa87PublicKey: Uint8Array;
  readonly c2spEd25519PublicKey?: Uint8Array;
  readonly expectedLogId?: string;
}

export interface VerifiedTransparencyCheckpoint {
  readonly logId: string;
  readonly treeSize: number;
  readonly logRoot: string;
  readonly mapRoot?: string;
  readonly issuedAt: string;
  readonly c2spNoteBody: string;
}

export interface VerifyC2spCosignatureLineInput {
  readonly line: string;
  readonly noteBody: string;
  readonly expectedWitnessId: string;
  readonly witnessEd25519PublicKey: Uint8Array;
}

export interface ParsedC2spCosignature {
  readonly witnessId: string;
  readonly keyIdHex: string;
  readonly timestampUnixSeconds: number;
  readonly signature: Uint8Array;
  readonly signatureBase64: string;
}

function unwrapKeyingOutcome<TValue>(
  outcome:
    | {
        readonly case: "signed" | "verified" | "cosignature";
        readonly value: TValue;
      }
    | { readonly case: "refusal"; readonly value: KeyingRefusal }
    | { readonly case: undefined; readonly value?: undefined },
): NonNullable<TValue> {
  if (
    (outcome.case === "signed" ||
      outcome.case === "verified" ||
      outcome.case === "cosignature") &&
    outcome.value !== undefined &&
    outcome.value !== null
  ) {
    return outcome.value;
  }
  throwCoreRefusal(outcome.case === "refusal" ? outcome.value : undefined);
}

function wireSigningOptions(input: {
  readonly randomness?: Uint8Array;
  readonly deterministic?: boolean;
}) {
  const opts: { randomness?: Uint8Array; deterministic?: boolean } = {};
  if (input.randomness !== undefined) opts.randomness = input.randomness;
  if (input.deterministic !== undefined)
    opts.deterministic = input.deterministic;
  return opts;
}

/**
 * Builds and ML-DSA-87 signs a canonical `root_identity_pop` statement in the
 * Rust core (with host CSPRNG hedged randomness by default unless
 * `deterministic: true` or explicit `randomness` is supplied).
 */
export async function signRootIdentityPop(
  input: SignRootIdentityPopInput,
): Promise<SignedRootIdentityPopResult> {
  const signed = unwrapKeyingOutcome(
    transparencyClient.signRootIdentityPop({
      userId: wireWellFormedString(input.userId, "root_identity_pop.userId"),
      identityTrustDomain: wireWellFormedString(
        input.identityTrustDomain,
        "root_identity_pop.identityTrustDomain",
      ),
      rootSigningPublicKey: input.rootSigningPublicKey,
      rootSigningSecretKey: input.rootSigningSecretKey,
      rootRecoveryPublicKey: input.rootRecoveryPublicKey,
      signedAt: wireWellFormedString(
        input.signedAt,
        "root_identity_pop.signedAt",
      ),
      ...wireSigningOptions(input),
    }).outcome,
  );
  return {
    signedJson: signed.signedJson,
    statementHash: signed.statementHash,
    leafFrameJson: signed.leafFrameJson,
    rfc6962LeafHash: unpackDigest(signed.rfc6962LeafHash),
  };
}

/**
 * Parses and cryptographically verifies a `root_identity_pop` JSON statement
 * against raw root public keys and expected trust domain.
 */
export async function verifyRootIdentityPop(
  input: VerifyRootIdentityPopInput,
): Promise<KeyingVerificationResult<VerifiedRootIdentityPop>> {
  return runVerifier(async () => {
    const {
      userId,
      identityTrustDomain,
      rootSigningKeyFingerprint,
      rootRecoveryKeyFingerprint,
      identityBundleFingerprint,
      signedAt,
      statementHash,
      leafFrameJson,
      rfc6962LeafHash,
    } = unwrapKeyingOutcome(
      transparencyClient.verifyRootIdentityPop({
        signedJson: wireWellFormedString(
          input.signedJson,
          "root_identity_pop.signedJson",
        ),
        rootSigningPublicKey: input.rootSigningPublicKey,
        rootRecoveryPublicKey: input.rootRecoveryPublicKey,
        expectedIdentityTrustDomain: wireWellFormedString(
          input.expectedIdentityTrustDomain,
          "root_identity_pop.expectedIdentityTrustDomain",
        ),
        ...(input.expectedUserId === undefined
          ? {}
          : {
              expectedUserId: wireWellFormedString(
                input.expectedUserId,
                "root_identity_pop.expectedUserId",
              ),
            }),
      }).outcome,
    );
    return {
      userId,
      identityTrustDomain,
      rootSigningKeyFingerprint,
      rootRecoveryKeyFingerprint,
      identityBundleFingerprint,
      signedAt,
      statementHash,
      leafFrameJson,
      rfc6962LeafHash: unpackDigest(rfc6962LeafHash),
    };
  });
}

/**
 * Dual-signs a transparency checkpoint in the Rust core with the authoritative
 * ML-DSA-87 log key and optional auxiliary C2SP Ed25519 `signed-note` seed.
 */
export async function signTransparencyCheckpoint(
  input: SignTransparencyCheckpointInput,
): Promise<SignedTransparencyCheckpointResult> {
  const mapRoot =
    input.mapRoot === undefined
      ? undefined
      : packDigest(input.mapRoot, "transparency checkpoint.mapRoot");
  const c2spEd25519Seed =
    input.c2spEd25519Seed === undefined
      ? undefined
      : wireFixedBytes(
          input.c2spEd25519Seed,
          ED25519_KEY_BYTES,
          "transparency checkpoint.c2spEd25519Seed",
        );
  const signed = unwrapKeyingOutcome(
    transparencyClient.signTransparencyCheckpoint({
      logId: wireWellFormedString(input.logId, "transparency checkpoint.logId"),
      treeSize: wireSafeNonNegativeInteger(
        input.treeSize,
        "transparency checkpoint.treeSize",
      ),
      logRoot: packDigest(input.logRoot, "transparency checkpoint.logRoot"),
      issuedAt: wireWellFormedString(
        input.issuedAt,
        "transparency checkpoint.issuedAt",
      ),
      logMlDsa87PublicKey: input.logMlDsa87PublicKey,
      logMlDsa87SecretKey: input.logMlDsa87SecretKey,
      ...wireSigningOptions(input),
      ...(mapRoot === undefined ? {} : { mapRoot }),
      ...(c2spEd25519Seed === undefined ? {} : { c2spEd25519Seed }),
    }).outcome,
  );
  return {
    checkpointJson: signed.checkpointJson,
    c2spNoteBody: signed.c2spNoteBody,
    ...(signed.c2spSignedNote === undefined
      ? {}
      : { c2spSignedNote: signed.c2spSignedNote }),
  };
}

/**
 * Verifies the authoritative ML-DSA-87 log signature (and optional auxiliary
 * C2SP Ed25519 note signature when `c2spEd25519PublicKey` is supplied) on a
 * signed transparency checkpoint JSON string. When `expectedLogId` is supplied,
 * also requires `checkpoint.logId === expectedLogId` (refusing mismatches with
 * `object_mismatch`).
 *
 * Note: attached `witnessCosignatures` are only validated syntactically and are
 * NOT cryptographically or quorum-verified by this call.
 */
export async function verifyTransparencyCheckpoint(
  input: VerifyTransparencyCheckpointInput,
): Promise<KeyingVerificationResult<VerifiedTransparencyCheckpoint>> {
  return runVerifier(async () => {
    const v = unwrapKeyingOutcome(
      transparencyClient.verifyTransparencyCheckpoint({
        checkpointJson: wireWellFormedString(
          input.checkpointJson,
          "transparency checkpoint.checkpointJson",
        ),
        logMlDsa87PublicKey: input.logMlDsa87PublicKey,
        ...(input.c2spEd25519PublicKey === undefined
          ? {}
          : {
              c2spEd25519PublicKey: wireFixedBytes(
                input.c2spEd25519PublicKey,
                ED25519_KEY_BYTES,
                "transparency checkpoint.c2spEd25519PublicKey",
              ),
            }),
        ...(input.expectedLogId === undefined
          ? {}
          : {
              expectedLogId: wireWellFormedString(
                input.expectedLogId,
                "transparency checkpoint.expectedLogId",
              ),
            }),
      }).outcome,
    );
    return {
      logId: v.logId,
      treeSize: unpackSafeNonNegativeInteger(
        v.treeSize,
        "transparency checkpoint.treeSize",
      ),
      logRoot: unpackDigest(v.logRoot),
      ...(v.mapRoot === undefined ? {} : { mapRoot: unpackDigest(v.mapRoot) }),
      issuedAt: v.issuedAt,
      c2spNoteBody: v.c2spNoteBody,
    };
  });
}

function unpackCosignature(cosig: {
  readonly witnessId: string;
  readonly keyId: Uint8Array;
  readonly timestampUnixSeconds: bigint;
  readonly signature: Uint8Array;
  readonly signatureBase64: string;
}): ParsedC2spCosignature {
  if (cosig.keyId.byteLength !== C2SP_KEY_ID_BYTES) {
    throw new Error("transparency core returned a malformed C2SP key ID");
  }
  if (cosig.signature.byteLength !== ED25519_SIGNATURE_BYTES) {
    throw new Error("transparency core returned a malformed C2SP signature");
  }
  return {
    witnessId: cosig.witnessId,
    keyIdHex: bytesToHex(cosig.keyId),
    timestampUnixSeconds: unpackSafeNonNegativeInteger(
      cosig.timestampUnixSeconds,
      "C2SP cosignature timestamp",
    ),
    signature: new Uint8Array(cosig.signature),
    signatureBase64: cosig.signatureBase64,
  };
}

/**
 * Parses one C2SP `cosignature/v1` witness signature line without verifying its
 * Ed25519 signature or witness identity. Call `verifyC2spCosignatureLine` to
 * authenticate a cosignature against a pinned witness key and checkpoint note.
 */
export async function parseC2spCosignatureLine(
  line: string,
): Promise<KeyingVerificationResult<ParsedC2spCosignature>> {
  return runVerifier(async () =>
    unpackCosignature(
      unwrapKeyingOutcome(
        transparencyClient.parseC2spCosignatureLine({
          line: wireWellFormedString(line, "C2SP cosignature line"),
        }).outcome,
      ),
    ),
  );
}

/**
 * Parses and strictly verifies one C2SP `cosignature/v1` witness signature line
 * against `expectedWitnessId`, `witnessEd25519PublicKey`, and `noteBody`.
 */
export async function verifyC2spCosignatureLine(
  input: VerifyC2spCosignatureLineInput,
): Promise<KeyingVerificationResult<ParsedC2spCosignature>> {
  return runVerifier(async () =>
    unpackCosignature(
      unwrapKeyingOutcome(
        transparencyClient.parseC2spCosignatureLine({
          line: wireWellFormedString(input.line, "C2SP cosignature line"),
          noteBody: wireWellFormedString(
            input.noteBody,
            "C2SP cosignature noteBody",
          ),
          expectedWitnessId: wireWellFormedString(
            input.expectedWitnessId,
            "C2SP expectedWitnessId",
          ),
          witnessEd25519PublicKey: wireFixedBytes(
            input.witnessEd25519PublicKey,
            ED25519_KEY_BYTES,
            "C2SP witness Ed25519 public key",
          ),
        }).outcome,
      ),
    ),
  );
}
