import { expect, test } from "bun:test";
import {
  computeDocumentContentKeyTargetHash,
  DOCUMENT_CONTENT_KEY_KEM_WRAP_SUITE,
  deriveDocumentContentKeyCommitment,
  generateSigningSeedAndKeyPair,
} from "@tearleads/crypto";
import type { DocumentContentKeyBundleResponse } from "@tearleads/validators/response";
import { signEpoch1BundleWithSigner } from "../../../../test/helpers/data/signedContentKeyBundleFixture";
import { recoverDocumentDekHistoryFromLog } from "../../../data/documents/shared/documentDek";
import { verifyHistoricalSyncContentKeyBundle } from "./syncHistoricalContentKeys";

async function buildEpoch1Bundle(): Promise<DocumentContentKeyBundleResponse> {
  const documentId = "00000000-0000-4000-8000-000000000101";
  const organizationId = "00000000-0000-4000-8000-000000000001";
  const linkSetManifestHash = "1".repeat(64);
  const openingManifestHash = "2".repeat(64);
  const contentKey = new Uint8Array(32).fill(0x42);
  const contentKeyCommitment = await deriveDocumentContentKeyCommitment({
    contentKey,
    contentKeyEpoch: 1,
    documentId,
  });
  const signer = {
    keyPair: generateSigningSeedAndKeyPair(),
    userId: "00000000-0000-4000-8000-000000000201",
  };
  const target = {
    containerId: "00000000-0000-4000-8000-000000000301",
    containerKeyEpoch: 1,
    containerKeyEpochId: "epoch-1",
    containerManifestHash: openingManifestHash,
  };
  const targetHash = await computeDocumentContentKeyTargetHash([target]);
  const signedBundle = await signEpoch1BundleWithSigner({
    authorizingManifestHashes: [openingManifestHash],
    contentKeyCommitment,
    documentId,
    linkSetManifestHash,
    openingContainerManifestHashes: [openingManifestHash],
    organizationId,
    signer,
  });
  return {
    contentKeyCommitment,
    contentKeyEpoch: 1,
    documentId,
    linkSetManifestHash,
    predecessorBridge: null,
    sealedKeyring: null,
    signedBundle,
    targetHash,
    targets: [
      {
        ...target,
        wrappedKey: "A".repeat(64),
        wrappingMetadata: {
          kemCipherText: `${"A".repeat(2091)}=`,
          suite: DOCUMENT_CONTENT_KEY_KEM_WRAP_SUITE,
        },
      },
    ],
  };
}

test("verifyHistoricalSyncContentKeyBundle fails closed when writerAuthorization or resolveProjectionUserKey is omitted", async () => {
  const bundle = await buildEpoch1Bundle();

  await expect(
    verifyHistoricalSyncContentKeyBundle({
      bundle,
    }),
  ).rejects.toThrow(
    "Historical document content-key bundle verification requires verified writer authorization",
  );

  // Explicitly opting into trustedLocalProjection bypasses remote verification
  // only for callers that already hold a locally trusted projection.
  await expect(
    verifyHistoricalSyncContentKeyBundle({
      bundle,
      trustedLocalProjection: true,
    }),
  ).resolves.toBeUndefined();
});

test("recoverDocumentDekHistoryFromLog fails closed when writerAuthorization or resolveUserKey is omitted", async () => {
  const bundle = await buildEpoch1Bundle();
  const contentKey = new Uint8Array(32).fill(0x42);
  const apiClient = {
    getDocumentDekLog: async () => ({
      documentId: bundle.documentId,
      epochs: [
        {
          contentKeyCommitment: bundle.contentKeyCommitment,
          contentKeyEpoch: bundle.contentKeyEpoch,
          linkSetManifestHash: bundle.linkSetManifestHash,
          predecessorBridge: null,
          sealedKeyring: null,
          signedBundle: bundle.signedBundle,
          targetHash: bundle.targetHash,
          targets: bundle.targets,
        },
      ],
      hasMore: false,
      nextAfterEpoch: null,
    }),
  };

  await expect(
    recoverDocumentDekHistoryFromLog({
      apiClient,
      containerKeksByEpochId: new Map(),
      currentBundle: {
        contentKeyCommitment: bundle.contentKeyCommitment,
        contentKeyEpoch: bundle.contentKeyEpoch,
      },
      currentContentKey: contentKey,
      documentId: bundle.documentId,
    }),
  ).rejects.toThrow(
    "Document DEK log verification requires verified writer authorization",
  );

  // Explicit trustedLocalProjection opt-in succeeds for locally trusted callers.
  const recovered = await recoverDocumentDekHistoryFromLog({
    apiClient,
    containerKeksByEpochId: new Map(),
    currentBundle: {
      contentKeyCommitment: bundle.contentKeyCommitment,
      contentKeyEpoch: bundle.contentKeyEpoch,
    },
    currentContentKey: contentKey,
    documentId: bundle.documentId,
    trustedLocalProjection: true,
  });
  expect(recovered.entriesByEpoch.get(1)?.keyMaterial).toEqual(contentKey);
});
