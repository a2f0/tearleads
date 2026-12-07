import { expect, spyOn, test } from "bun:test";
import { defaultCoreTransport } from "@tearleads/core/wasm";
import type { SignedDocumentContentKeyBundle } from "@tearleads/crypto";
import { assertCarriedEpochArtifactsMatchExisting } from "./documentContentKeyBundleVerification";
import {
  DocumentContentKeyBundleError,
  type StoredDocumentContentKeyBundle,
} from "./documentContentKeyTargets";

const HASH = "a".repeat(64);
const COMMITMENT = "b".repeat(64);

function makeSignedBundle(): SignedDocumentContentKeyBundle {
  return {
    version: 1,
    documentId: "6f1b1f8e-4f5a-4c4e-9a52-6f0a1b2c3d4e",
    organizationId: "1f1b1f8e-4f5a-4c4e-9a52-6f0a1b2c3d4e",
    linkSetManifestHash: HASH,
    openingContainerManifestHashes: [HASH],
    authorizingManifestHashes: [HASH],
    contentKeyEpoch: 1,
    contentKeyCommitment: COMMITMENT,
    predecessorBridgeHash: null,
    sealedKeyringHash: null,
    signerUserId: "2f1b1f8e-4f5a-4c4e-9a52-6f0a1b2c3d4e",
    signerDeviceId: "device-1",
    signerKeyFingerprint: "c".repeat(64),
    signedAt: "2026-01-01T00:00:00.000Z",
    signature: "AAAA",
  };
}

function makeStoredBundle(
  signedBundle: SignedDocumentContentKeyBundle,
): StoredDocumentContentKeyBundle {
  return {
    bundleHash: "d".repeat(64),
    contentKeyCommitment: COMMITMENT,
    contentKeyEpoch: 1,
    documentId: signedBundle.documentId,
    linkSetManifestHash: HASH,
    predecessorBridge: null,
    sealedKeyring: null,
    signedBundle,
    targetHash: "e".repeat(64),
    targets: [],
  };
}

test("unexpected hashing errors are not converted into 400 bundle errors", async () => {
  const signedBundle = makeSignedBundle();
  const secret = "postgres://app:bundle-secret-99@db.internal:5432/prod";
  // The bundle hash is computed by `@tearleads/core`: its transport fails for
  // that call, and answers every other.
  const dispatch = defaultCoreTransport.dispatch;
  let hashingFailed = false;
  const dispatchSpy = spyOn(
    defaultCoreTransport,
    "dispatch",
  ).mockImplementation((request) => {
    if (
      new TextDecoder()
        .decode(request)
        .includes("/DocumentContentKeyBundleHash")
    ) {
      hashingFailed = true;
      throw new Error(`crypto backend failed (${secret})`);
    }
    return dispatch(request);
  });
  let caught: unknown;
  try {
    await assertCarriedEpochArtifactsMatchExisting({
      existingBundle: makeStoredBundle(signedBundle),
      onConflict: (message) => new DocumentContentKeyBundleError(message, 409),
      signedBundle,
    });
  } catch (error) {
    caught = error;
  } finally {
    dispatchSpy.mockRestore();
  }
  expect(hashingFailed).toBe(true);
  expect(caught).toBeInstanceOf(Error);
  expect(caught).not.toBeInstanceOf(DocumentContentKeyBundleError);
});

test("invalid carried signed bundle shapes still fail with 400 DocumentContentKeyBundleError", async () => {
  const signedBundle = makeSignedBundle();
  let caught: unknown;
  try {
    await assertCarriedEpochArtifactsMatchExisting({
      existingBundle: makeStoredBundle(signedBundle),
      onConflict: (message) => new DocumentContentKeyBundleError(message, 409),
      signedBundle: { ...signedBundle, contentKeyEpoch: 0 },
    });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DocumentContentKeyBundleError);
  expect(caught).toMatchObject({ status: 400 });
});
