import { expect, test } from "bun:test";
import {
  DOCUMENT_DEK_LOG_PAGE_LIMIT,
  isDocumentContentKeyKeyringWireRecord,
  isDocumentContentKeyPredecessorBridgeWireRecord,
  isSignedDocumentContentKeyBundleWireRecord,
  MAX_DOCUMENT_CONTENT_KEY_EPOCH,
  MAX_SEALED_DOCUMENT_CONTENT_KEY_KEYRING_BASE64_LENGTH,
  sealedDocumentContentKeyKeyringBytes,
} from "./documentContentKeyWire";

function keyringRecord(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    sealingSuite:
      "tearleads.document.content-key-keyring.aes-256-gcm-current-dek",
    documentId: "doc-1",
    contentKeyEpoch: 2,
    contentKeyCommitment: "a".repeat(64),
    iv: "A".repeat(16),
    sealed: "A".repeat(120),
    ...overrides,
  };
}

function bridgeRecord(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    wrappingSuite:
      "tearleads.document.content-key-wrap.aes-256-gcm-predecessor-dek",
    documentId: "doc-1",
    predecessorEpoch: 1,
    predecessorCommitment: "a".repeat(64),
    successorEpoch: 2,
    successorCommitment: "b".repeat(64),
    iv: "A".repeat(16),
    wrappedKey: "A".repeat(64),
    ...overrides,
  };
}

test("the sealed DEK keyring length equation is exact per epoch", () => {
  expect(sealedDocumentContentKeyKeyringBytes(2)).toBe(8 + 64 + 16);
  expect(sealedDocumentContentKeyKeyringBytes(5)).toBe(8 + 4 * 64 + 16);
  expect(MAX_SEALED_DOCUMENT_CONTENT_KEY_KEYRING_BASE64_LENGTH).toBe(
    Math.ceil(
      sealedDocumentContentKeyKeyringBytes(MAX_DOCUMENT_CONTENT_KEY_EPOCH) / 3,
    ) * 4,
  );
  expect(DOCUMENT_DEK_LOG_PAGE_LIMIT).toBe(256);
});

test("the DEK keyring wire guard accepts sound records and rejects oversized or malformed ones", () => {
  expect(isDocumentContentKeyKeyringWireRecord(keyringRecord())).toBe(true);
  expect(
    isDocumentContentKeyKeyringWireRecord(
      keyringRecord({
        sealed: "A".repeat(
          MAX_SEALED_DOCUMENT_CONTENT_KEY_KEYRING_BASE64_LENGTH + 4,
        ),
      }),
    ),
  ).toBe(false);
  expect(
    isDocumentContentKeyKeyringWireRecord(
      keyringRecord({ iv: "A".repeat(32) }),
    ),
  ).toBe(false);
  expect(
    isDocumentContentKeyKeyringWireRecord(
      keyringRecord({ contentKeyEpoch: 1 }),
    ),
  ).toBe(false);
  expect(
    isDocumentContentKeyKeyringWireRecord(
      keyringRecord({ contentKeyEpoch: MAX_DOCUMENT_CONTENT_KEY_EPOCH + 1 }),
    ),
  ).toBe(false);
  expect(
    isDocumentContentKeyKeyringWireRecord(keyringRecord({ version: 2 })),
  ).toBe(false);
  expect(isDocumentContentKeyKeyringWireRecord(null)).toBe(false);
});

test("the DEK predecessor bridge wire guard accepts sound records and rejects oversized or malformed ones", () => {
  expect(isDocumentContentKeyPredecessorBridgeWireRecord(bridgeRecord())).toBe(
    true,
  );
  expect(
    isDocumentContentKeyPredecessorBridgeWireRecord(
      bridgeRecord({ wrappedKey: "A".repeat(80) }),
    ),
  ).toBe(false);
  expect(
    isDocumentContentKeyPredecessorBridgeWireRecord(
      bridgeRecord({ predecessorEpoch: 0 }),
    ),
  ).toBe(false);
  expect(
    isDocumentContentKeyPredecessorBridgeWireRecord(
      bridgeRecord({ successorEpoch: 1 }),
    ),
  ).toBe(false);
  expect(
    isDocumentContentKeyPredecessorBridgeWireRecord(
      bridgeRecord({ predecessorCommitment: "a".repeat(65) }),
    ),
  ).toBe(false);
  expect(isDocumentContentKeyPredecessorBridgeWireRecord(null)).toBe(false);
});

test("the signed document content-key bundle wire guard accepts sound records and rejects invalid ones", () => {
  const valid = {
    version: 1,
    documentId: "doc-1",
    organizationId: "org-1",
    linkSetManifestHash: "a".repeat(64),
    openingContainerManifestHashes: ["b".repeat(64)],
    authorizingManifestHashes: ["b".repeat(64)],
    contentKeyEpoch: 1,
    contentKeyCommitment: "c".repeat(64),
    predecessorBridgeHash: null,
    sealedKeyringHash: null,
    signerUserId: "user-1",
    signerDeviceId: "device-1",
    signerKeyFingerprint: "d".repeat(64),
    signedAt: "2026-12-04T00:00:00.000Z",
    signature: "A".repeat(16),
  };
  expect(isSignedDocumentContentKeyBundleWireRecord(valid)).toBe(true);
  expect(
    isSignedDocumentContentKeyBundleWireRecord({
      ...valid,
      contentKeyEpoch: 0,
    }),
  ).toBe(false);
  expect(
    isSignedDocumentContentKeyBundleWireRecord({
      ...valid,
      contentKeyEpoch: MAX_DOCUMENT_CONTENT_KEY_EPOCH + 1,
    }),
  ).toBe(false);
  expect(
    isSignedDocumentContentKeyBundleWireRecord({
      ...valid,
      version: 2,
    }),
  ).toBe(false);
  expect(isSignedDocumentContentKeyBundleWireRecord(null)).toBe(false);
});
