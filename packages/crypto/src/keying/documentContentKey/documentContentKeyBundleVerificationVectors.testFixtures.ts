import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import { toFingerprint } from "../../primitives/fingerprint";
import { pqcClient } from "../../primitives/pqcClient";
import { generateSigningKeyPair } from "../../signing/generateKeyPair";
import { encodeDomainPayload } from "../core/canonical";
import {
  normalizeUnsignedDocumentContentKeyBundle,
  type VerifyDocumentContentKeyBundleInput,
} from "./documentContentKeyBundle";
import { computeDocumentContentKeyKeyringHash } from "./documentContentKeyKeyring";
import { computeDocumentContentKeyPredecessorBridgeHash } from "./documentContentKeyPredecessor";
import type {
  DocumentContentKeyKeyring,
  DocumentContentKeyPredecessorBridge,
  SignedDocumentContentKeyBundle,
  UnsignedDocumentContentKeyBundle,
} from "./documentContentKeyTypes";
import {
  COMMITMENT_1,
  COMMITMENT_2,
  VECTOR_DOCUMENT_ID,
  VECTOR_ORGANIZATION_ID,
  vectorBridge,
  vectorBytes,
  vectorFirstEpochBundle,
  vectorKeyring,
  vectorUnsignedBundle,
} from "./documentContentKeyVectors.testFixtures";

export const VERIFY_BUNDLE = "verifyBundle";

export type Expected = Omit<
  VerifyDocumentContentKeyBundleInput,
  | "bundle"
  | "predecessorBridge"
  | "requireSealedKeyring"
  | "sealedKeyring"
  | "signerPublicKey"
>;

/**
 * What one vector gives the verifier. `signatureHolds` is not read by it: it
 * tells the core's replay, which checks no signature, what the check of the
 * bundle's signature under `signerPublicKey` answers.
 */
export interface VerifyArgs {
  readonly bundle: SignedDocumentContentKeyBundle;
  /** The signer's public key, in base64. */
  readonly signerPublicKey: string;
  readonly expected: Expected;
  readonly predecessorBridge: DocumentContentKeyPredecessorBridge | null;
  readonly sealedKeyring: DocumentContentKeyKeyring | null;
  readonly requireSealedKeyring?: boolean | undefined;
  readonly signatureHolds: boolean;
}

const signer = generateSigningKeyPair(vectorBytes(32, 101));
export const otherSigner = generateSigningKeyPair(vectorBytes(32, 102));
export const bridge = vectorBridge();
export const keyring = vectorKeyring();

/** `signature` with one bit of its first byte changed. */
export function tampered(signature: string): string {
  const bytes = base64ToBytes(signature);
  bytes[0] = (bytes[0] ?? 0) ^ 1;
  return bytesToBase64(bytes);
}

/** A named input of the verifier. */
export type NamedInput = readonly [string, VerifyArgs];

/** What every case is a variation of. */
export interface Fixture {
  readonly unsigned: UnsignedDocumentContentKeyBundle;
  readonly signed: SignedDocumentContentKeyBundle;
  /** An honest bundle past epoch 1, held to every expectation. */
  readonly honest: VerifyArgs;
  readonly honestFirstEpoch: VerifyArgs;
  /** The expectations a caller must give. */
  readonly required: Expected;
  /** `honest` with `expected` in place of what it expects. */
  readonly expecting: (expected: Partial<Expected>) => VerifyArgs;
  readonly opening0: string;
  readonly opening1: string;
  readonly shortKey: Uint8Array;
  readonly shortKeyFingerprint: string;
}

export const otherDocument = "document-2";

// `signDocumentContentKeyBundle` signs with fresh randomness. A vector is the
// same on every run, so these are signed without any.
function sign(bundle: unknown): SignedDocumentContentKeyBundle {
  const normalized = normalizeUnsignedDocumentContentKeyBundle(bundle);
  const { signature } = pqcClient.mlDsa87Sign({
    message: encodeDomainPayload(
      "tearleads.keying.document-content-key-bundle-signing",
      { ...normalized },
    ),
    secretKey: signer.signingPrivateKey,
    deterministic: true,
  });
  return { ...normalized, signature: bytesToBase64(signature) };
}

export async function verifyFixture(): Promise<Fixture> {
  const signerKeyFingerprint = await toFingerprint(signer.signingPublicKey);
  const unsigned = {
    ...vectorUnsignedBundle(),
    predecessorBridgeHash:
      await computeDocumentContentKeyPredecessorBridgeHash(bridge),
    sealedKeyringHash: await computeDocumentContentKeyKeyringHash(keyring),
    signerKeyFingerprint,
  };
  const signed = sign(unsigned);
  const firstEpoch = sign({
    ...vectorFirstEpochBundle(),
    signerKeyFingerprint,
  });
  const honest: VerifyArgs = {
    bundle: signed,
    signerPublicKey: bytesToBase64(signer.signingPublicKey),
    expected: {
      expectedDocumentId: VECTOR_DOCUMENT_ID,
      expectedOrganizationId: VECTOR_ORGANIZATION_ID,
      expectedContentKeyEpoch: 2,
      expectedContentKeyCommitment: COMMITMENT_2,
      expectedLinkSetManifestHash: unsigned.linkSetManifestHash,
      expectedOpeningContainerManifestHashes:
        unsigned.openingContainerManifestHashes,
      expectedAuthorizingManifestHashes: unsigned.authorizingManifestHashes,
      expectedPredecessorCommitment: COMMITMENT_1,
      expectedSignerUserId: unsigned.signerUserId,
      expectedSignerDeviceId: unsigned.signerDeviceId,
    },
    predecessorBridge: bridge,
    sealedKeyring: keyring,
    signatureHolds: true,
  };
  const required: Expected = {
    expectedDocumentId: VECTOR_DOCUMENT_ID,
    expectedOrganizationId: VECTOR_ORGANIZATION_ID,
    expectedContentKeyEpoch: 2,
    expectedContentKeyCommitment: COMMITMENT_2,
  };
  const [opening0 = "", opening1 = ""] =
    unsigned.openingContainerManifestHashes;
  const shortKey = vectorBytes(10, 4);
  return {
    unsigned,
    signed,
    honest,
    honestFirstEpoch: {
      ...honest,
      bundle: firstEpoch,
      expected: {
        ...required,
        expectedContentKeyEpoch: 1,
        expectedContentKeyCommitment: COMMITMENT_1,
      },
      predecessorBridge: null,
      sealedKeyring: null,
    },
    required,
    expecting: (expected) => ({
      ...honest,
      expected: { ...honest.expected, ...expected },
    }),
    opening0,
    opening1,
    shortKey,
    shortKeyFingerprint: await toFingerprint(shortKey),
  };
}
