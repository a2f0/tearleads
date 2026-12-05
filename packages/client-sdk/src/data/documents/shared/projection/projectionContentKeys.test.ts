import { expect, test } from "bun:test";
import {
  type ContentKeyEnvelopeKind,
  computeDocumentContentKeyTargetHash,
  deriveContainerKekWrappingPublicKey,
  wrapContentKeyToContainerPublicKey,
} from "@tearleads/crypto";
import { placeholderSignedDocumentContentKeyBundle } from "../../../../../test/helpers/data/signedContentKeyBundleFixture";
import { targetEnvelopeReference } from "../readers";
import {
  DocumentContentKeyCommitmentError,
  deriveDocumentContentKeyCommitment,
} from "../sync/contentKeyCommitment";
import {
  unwrapContentKeyTargetForKind,
  unwrapDocumentContentKeyFromBundle,
} from "./projectionContentKeys";

const SEALED = {
  objectId: "document-a",
  contentKeyEpoch: 2,
  containerId: "c1",
  containerKeyEpochId: "e1",
};

async function wrapFor(kind: ContentKeyEnvelopeKind) {
  const containerKek = crypto.getRandomValues(new Uint8Array(32));
  const contentKey = crypto.getRandomValues(new Uint8Array(32));
  const wrapped = await wrapContentKeyToContainerPublicKey({
    binding: {
      kind,
      ...SEALED,
    },
    containerKeyPublicKey: await deriveContainerKekWrappingPublicKey({
      containerId: SEALED.containerId,
      keyMaterial: containerKek,
    }),
    contentKey,
  });
  return {
    containerKek,
    contentKey,
    envelope: {
      containerId: SEALED.containerId,
      containerKeyEpochId: SEALED.containerKeyEpochId,
      ...wrapped,
    },
  };
}

test("a stored envelope with an unrecognized metadata key still unwraps", async () => {
  const { containerKek, contentKey, envelope } = await wrapFor("Document");
  expect(
    await unwrapContentKeyTargetForKind({
      containerKek,
      contentKeyEpoch: SEALED.contentKeyEpoch,
      envelope: {
        ...envelope,
        wrappingMetadata: {
          ...envelope.wrappingMetadata,
          unrecognized: "written by a newer build",
        },
      },
      kind: "Document",
      objectId: SEALED.objectId,
    }),
  ).toEqual(contentKey);
});

test("an unwrap failure names the target and what was wrong with it", async () => {
  // A blob wrap read as a document one: the caller supplies which target it
  // was, the decoder supplies what was wrong, and neither is dropped.
  const { containerKek, envelope } = await wrapFor("Blob");
  await expect(
    unwrapContentKeyTargetForKind({
      containerKek,
      contentKeyEpoch: SEALED.contentKeyEpoch,
      decryptErrorMessage:
        "Document content-key target for container c1 at epoch e1 could not be unwrapped",
      envelope,
      kind: "Document",
      objectId: SEALED.objectId,
    }),
  ).rejects.toThrow(
    "at epoch e1 could not be unwrapped: Document content-key target uses an unknown suite",
  );
});

test("a wrap served for another document or epoch does not open (#2365, #19)", async () => {
  // A server pairing document A's envelope with document B's bundle, or an
  // older epoch's envelope with a newer bundle, must not yield a key.
  const { containerKek, envelope } = await wrapFor("Document");
  for (const served of [
    { objectId: "document-b", contentKeyEpoch: SEALED.contentKeyEpoch },
    { objectId: SEALED.objectId, contentKeyEpoch: SEALED.contentKeyEpoch + 1 },
  ]) {
    await expect(
      unwrapContentKeyTargetForKind({
        containerKek,
        ...served,
        envelope,
        kind: "Document",
      }),
    ).rejects.toThrow();
  }
});

test("a bundle naming another document is refused before any unwrap", async () => {
  // The reader supplies the document it is reading; a server-chosen id in the
  // bundle would otherwise pick which document's wraps get opened.
  await expect(
    unwrapDocumentContentKeyFromBundle(
      {
        contentKeyCommitment: "c".repeat(64),
        contentKeyEpoch: SEALED.contentKeyEpoch,
        documentId: "document-b",
        linkSetManifestHash: "link-set",
        predecessorBridge: null,
        sealedKeyring: null,
        signedBundle: placeholderSignedDocumentContentKeyBundle({
          contentKeyCommitment: "c".repeat(64),
          contentKeyEpoch: SEALED.contentKeyEpoch,
          documentId: "document-b",
          linkSetManifestHash: "a".repeat(64),
          openingContainerManifestHashes: ["b".repeat(64)],
        }),
        targetHash: await computeDocumentContentKeyTargetHash([]),
        targets: [],
      },
      SEALED.objectId,
      new Map(),
    ),
  ).rejects.toThrow("Document content-key bundle names another document");
});

test("an unwrapped key the epoch did not commit to is refused", async () => {
  const { containerKek, contentKey, envelope } = await wrapFor("Document");
  const target = {
    ...envelope,
    containerKeyEpoch: 1,
    containerManifestHash: "a".repeat(64),
  };
  const contentKeyCommitment = await deriveDocumentContentKeyCommitment({
    contentKey,
    contentKeyEpoch: SEALED.contentKeyEpoch,
    documentId: SEALED.objectId,
  });
  const bundle = {
    contentKeyCommitment,
    contentKeyEpoch: SEALED.contentKeyEpoch,
    documentId: SEALED.objectId,
    linkSetManifestHash: "link-set",
    predecessorBridge: null,
    sealedKeyring: null,
    signedBundle: placeholderSignedDocumentContentKeyBundle({
      contentKeyCommitment,
      contentKeyEpoch: SEALED.contentKeyEpoch,
      documentId: SEALED.objectId,
      linkSetManifestHash: "a".repeat(64),
      openingContainerManifestHashes: [target.containerManifestHash],
    }),
    targetHash: await computeDocumentContentKeyTargetHash([
      targetEnvelopeReference(target),
    ]),
    targets: [target],
  };
  const keks = new Map([[SEALED.containerKeyEpochId, containerKek]]);
  expect(
    await unwrapDocumentContentKeyFromBundle(bundle, SEALED.objectId, keks),
  ).toEqual(contentKey);
  // A wrap of another key than the one the epoch's opener committed to: no
  // update of the epoch could be judged under it, so it opens nothing.
  await expect(
    unwrapDocumentContentKeyFromBundle(
      { ...bundle, contentKeyCommitment: "d".repeat(64) },
      SEALED.objectId,
      keks,
    ),
  ).rejects.toBeInstanceOf(DocumentContentKeyCommitmentError);
});
