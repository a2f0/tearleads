import { expect, test } from "bun:test";
import { MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS } from "@tearleads/validators/util";
import { toFingerprint } from "../../primitives/fingerprint";
import { generateSigningKeyPair } from "../../signing/generateKeyPair";
import { KeyingVerificationError } from "../core/verificationError";
import {
  normalizeSignedDocumentContentKeyBundle,
  normalizeUnsignedDocumentContentKeyBundle,
  signDocumentContentKeyBundle,
  verifyDocumentContentKeyBundle,
} from "./documentContentKeyBundle";
import { normalizeDocumentContentKeyKeyring } from "./documentContentKeyKeyring";
import { normalizeDocumentContentKeyPredecessorBridge } from "./documentContentKeyPredecessor";
import {
  vectorBridge,
  vectorBytes,
  vectorFirstEpochBundle,
  vectorHashes,
  vectorKeyring,
  vectorUnsignedBundle,
} from "./documentContentKeyVectors.testFixtures";

/*
 * What the recorded vectors cannot hold of the bundle verifiers: a list at
 * its limit, which is too long for a vector's line, and an expected epoch
 * without end, which a vector's JSON cannot say.
 */

function refusalOf(run: () => unknown): [string, string] {
  try {
    run();
  } catch (error) {
    if (error instanceof KeyingVerificationError) {
      return [error.code, error.message];
    }
    throw error;
  }
  throw new Error("expected a refusal");
}

test("a bundle may cite as many authorizing manifests as its limit, and no more", () => {
  const atLimit = {
    ...vectorUnsignedBundle(),
    authorizingManifestHashes: vectorHashes(
      MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS,
    ),
  };
  expect(normalizeUnsignedDocumentContentKeyBundle(atLimit)).toEqual(atLimit);
  expect(
    refusalOf(() =>
      normalizeUnsignedDocumentContentKeyBundle({
        ...atLimit,
        authorizingManifestHashes: vectorHashes(
          MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS + 1,
        ),
      }),
    ),
  ).toEqual([
    "invalid_shape",
    "document content-key bundle.authorizingManifestHashes exceeds MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS",
  ]);
});

test("a bundle too long to cross is refused as one over its limits is", () => {
  const oversized = {
    ...vectorUnsignedBundle(),
    authorizingManifestHashes: vectorHashes(
      2 * MAX_DOCUMENT_SYNC_AUTHORIZATION_PATH_REFS,
    ),
  };
  expect(
    refusalOf(() => normalizeUnsignedDocumentContentKeyBundle(oversized)),
  ).toEqual([
    "invalid_shape",
    "document content-key bundle is larger than a keying request carries",
  ]);
  expect(
    refusalOf(() =>
      normalizeSignedDocumentContentKeyBundle({
        ...vectorUnsignedBundle(),
        signature: "s".repeat(600_000),
      }),
    ),
  ).toEqual([
    "invalid_shape",
    "document content-key bundle is larger than a keying request carries",
  ]);
});

test("the normalizers return their fields in the order they always have", () => {
  const signed = { ...vectorUnsignedBundle(), signature: "c2lnbmF0dXJl" };
  const reversed = (value: object) =>
    Object.fromEntries(Object.entries(value).reverse());
  expect(
    Object.keys(normalizeSignedDocumentContentKeyBundle(reversed(signed))),
  ).toEqual(Object.keys(signed));
  expect(
    Object.keys(
      normalizeUnsignedDocumentContentKeyBundle(
        reversed(vectorFirstEpochBundle()),
      ),
    ),
  ).toEqual(Object.keys(vectorFirstEpochBundle()));
  expect(
    Object.keys(normalizeDocumentContentKeyKeyring(reversed(vectorKeyring()))),
  ).toEqual(Object.keys(vectorKeyring()));
  expect(
    Object.keys(
      normalizeDocumentContentKeyPredecessorBridge(reversed(vectorBridge())),
    ),
  ).toEqual(Object.keys(vectorBridge()));
  expect(
    normalizeUnsignedDocumentContentKeyBundle(vectorFirstEpochBundle()),
  ).toEqual(vectorFirstEpochBundle());
});

test("a bundle behind an expected epoch without end is a rollback", async () => {
  const signer = generateSigningKeyPair(vectorBytes(32, 101));
  const unsigned = {
    ...vectorFirstEpochBundle(),
    signerKeyFingerprint: await toFingerprint(signer.signingPublicKey),
  };
  const input = {
    bundle: signDocumentContentKeyBundle(unsigned, signer.signingPrivateKey),
    signerPublicKey: signer.signingPublicKey,
    expectedDocumentId: unsigned.documentId,
    expectedOrganizationId: unsigned.organizationId,
    expectedContentKeyEpoch: 1,
    expectedContentKeyCommitment: unsigned.contentKeyCommitment,
    predecessorBridge: null,
    sealedKeyring: null,
  };
  expect((await verifyDocumentContentKeyBundle(input)).ok).toBe(true);
  const behind = await verifyDocumentContentKeyBundle({
    ...input,
    expectedContentKeyEpoch: Number.POSITIVE_INFINITY,
  });
  expect(behind.ok).toBe(false);
  if (!behind.ok) {
    expect(behind.error.code).toBe("rollback");
    expect(behind.error.message).toBe(
      "document content-key bundle contentKeyEpoch regresses behind expected epoch",
    );
  }
});
