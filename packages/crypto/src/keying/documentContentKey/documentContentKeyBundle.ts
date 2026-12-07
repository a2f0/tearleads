import { bytesToBase64 } from "@tearleads/encoding";
import { sign } from "../../signing/sign";
import { encodeArtifactJson } from "../core/artifactJson";
import { computeKeyingDomainHash } from "../core/canonical";
import { digestHex, settleKeyingOutcome } from "../core/coreKeying";
import { keyingRefusalToError } from "../core/coreRefusal";
import { documentKeyingClient } from "../core/documentKeyingClient";
import { runVerifier } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import {
  type DocumentContentKeyKeyring,
  type DocumentContentKeyPredecessorBridge,
  makeVerifiedDocumentContentKeyBundle,
  type SignedDocumentContentKeyBundle,
  type UnsignedDocumentContentKeyBundle,
  type VerifiedDocumentContentKeyBundle,
} from "./documentContentKeyTypes";
import {
  asDouble,
  BRIDGE_BOUND,
  BUNDLE_BOUND,
  type BundleSigningInputView,
  type BundleVerifiedView,
  type BundleView,
  crossKeyring,
  keyringFromView,
  outcomeValue,
  sealedInPartsField,
  signedBundleFromView,
  unsignedBundleFromView,
} from "./documentContentKeyWire";

/*
 * Document content-key bundles are normalized, hashed, and verified by
 * `@tearleads/core` (`keying/document/content_key_bundle.rs`). Signing one
 * takes its signer's key, which stays here: the core normalizes the bundle
 * and frames the bytes to sign.
 */

function normalizeBundle(value: unknown, signed: boolean) {
  const { outcome } = documentKeyingClient.normalizeDocumentContentKeyBundle({
    bundle: encodeArtifactJson(value, BUNDLE_BOUND),
    signed,
  });
  return outcomeValue<BundleView>(outcome);
}

export function normalizeUnsignedDocumentContentKeyBundle(
  value: unknown,
): UnsignedDocumentContentKeyBundle {
  return unsignedBundleFromView(normalizeBundle(value, false));
}

export function normalizeSignedDocumentContentKeyBundle(
  value: unknown,
): SignedDocumentContentKeyBundle {
  return signedBundleFromView(normalizeBundle(value, true));
}

export async function computeDocumentContentKeyBundleHash(
  bundle: SignedDocumentContentKeyBundle,
): Promise<string> {
  const { outcome } = documentKeyingClient.documentContentKeyBundleHash({
    bundle: encodeArtifactJson(bundle, BUNDLE_BOUND),
  });
  return digestHex(outcome);
}

/**
 * The normalized bundle and the bytes its signature covers, from one call
 * into the core.
 */
export function documentContentKeyBundleSigningInput(bundle: unknown): {
  readonly bundle: UnsignedDocumentContentKeyBundle;
  readonly signingBytes: Uint8Array;
} {
  const { outcome } = documentKeyingClient.documentContentKeyBundleSigningInput(
    { bundle: encodeArtifactJson(bundle, BUNDLE_BOUND) },
  );
  const input = outcomeValue<BundleSigningInputView>(outcome);
  return {
    bundle: unsignedBundleFromView(input.bundle),
    signingBytes: input.signingBytes,
  };
}

export function signDocumentContentKeyBundle(
  bundle: UnsignedDocumentContentKeyBundle,
  signingPrivateKey: Uint8Array,
): SignedDocumentContentKeyBundle {
  const input = documentContentKeyBundleSigningInput(bundle);
  const signature = sign(input.signingBytes, signingPrivateKey);
  return {
    ...input.bundle,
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

/**
 * What the caller holds the bundle to, as it crosses: each value as it is,
 * and none for one the caller left out. The expected epoch crosses beside
 * these, as the number it is.
 */
function expectations(
  input: VerifyDocumentContentKeyBundleInput,
): Record<string, unknown> {
  const given = {
    expectedDocumentId: input.expectedDocumentId,
    expectedOrganizationId: input.expectedOrganizationId,
    expectedContentKeyCommitment: input.expectedContentKeyCommitment,
    expectedLinkSetManifestHash: input.expectedLinkSetManifestHash,
    expectedOpeningContainerManifestHashes:
      input.expectedOpeningContainerManifestHashes,
    expectedAuthorizingManifestHashes: input.expectedAuthorizingManifestHashes,
    expectedPredecessorCommitment: input.expectedPredecessorCommitment,
    expectedSignerUserId: input.expectedSignerUserId,
    expectedSignerDeviceId: input.expectedSignerDeviceId,
    requireSealedKeyring: input.requireSealedKeyring,
  };
  return Object.fromEntries(
    Object.entries(given).filter(([, value]) => value !== undefined),
  );
}

/**
 * Verifies a signed bundle in one call into the core, which answers with the
 * signature left to check and with what it found behind it: the bridge and
 * the keyring are held to the bundle only once its signature holds.
 */
export async function verifyDocumentContentKeyBundle(
  input: VerifyDocumentContentKeyBundleInput,
): Promise<KeyingVerificationResult<VerifiedDocumentContentKeyBundle>> {
  return runVerifier(async () => {
    const keyring = crossKeyring(input.sealedKeyring);
    const response = documentKeyingClient.verifyDocumentContentKeyBundle({
      bundle: encodeArtifactJson(input.bundle, BUNDLE_BOUND),
      signerPublicKey: input.signerPublicKey,
      expected: encodeArtifactJson(expectations(input), BUNDLE_BOUND),
      expectedContentKeyEpoch: asDouble(input.expectedContentKeyEpoch),
      predecessorBridge: encodeArtifactJson(
        input.predecessorBridge,
        BRIDGE_BOUND,
      ),
      sealedKeyring: keyring.keyring,
      ...sealedInPartsField(keyring),
    });
    const verified = await settleKeyingOutcome<BundleVerifiedView>(
      response.obligations,
      response.outcome,
    );
    const bundle = signedBundleFromView(verified.bundle);
    // A keyring whose sealed text crossed in parts is hashed here, in
    // pieces: the core checked all else of it and left this, its last check.
    if (keyring.sealed !== undefined) {
      if (verified.sealedKeyring === undefined) {
        throw new Error(
          "@tearleads/core accepted a bundle without its sealed keyring",
        );
      }
      const sealedKeyringHash = await computeKeyingDomainHash(
        "tearleads.keying.document-content-key-keyring",
        { ...keyringFromView(verified.sealedKeyring, keyring.sealed) },
      );
      if (sealedKeyringHash !== bundle.sealedKeyringHash) {
        throw keyingRefusalToError(verified.sealedKeyringHashMismatch);
      }
    }
    return makeVerifiedDocumentContentKeyBundle({
      bundle,
      bundleHash: digestHex({ case: "digest", value: verified.bundleHash }),
    });
  });
}
