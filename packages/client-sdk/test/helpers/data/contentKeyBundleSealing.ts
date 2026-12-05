import {
  deriveContainerKekWrappingPublicKey,
  verifyDocumentContentKeyKeyringEntry,
  wrapContentKeyToContainerPublicKey,
} from "@tearleads/crypto";
import type {
  ContainerWriterProjectionResponse,
  DocumentContentKeyBundleResponse,
} from "@tearleads/validators/response";
import { unwrapContainerKekPath } from "../../../src/data/documents/shared/containerKek/containerKekPath";
import { sealRotatedDocumentContentKeyBundleArtifacts } from "../../../src/data/documents/shared/documentDek";
import { deriveDocumentContentKeyCommitment } from "../../../src/data/documents/shared/sync/contentKeyCommitment";
import type { DocumentCreateAuthor } from "../../../src/data/documents/shared/types";
import { signEpoch1ContentKeyBundleForFixture } from "./signedContentKeyBundleFixture";

async function syntheticPredecessorEntries(input: {
  readonly contentKeyEpoch: number;
  readonly documentId: string;
  readonly successorContentKey: Uint8Array;
}) {
  const entries = [];
  for (let epoch = 1; epoch < input.contentKeyEpoch; epoch += 1) {
    const keyMaterial = new Uint8Array(32).fill(0x5a ^ (epoch & 0xff));
    keyMaterial[0] = (epoch & 0xff) ^ 0xa5;
    keyMaterial[1] = ((epoch >> 8) & 0xff) ^ 0x3c;
    if (
      keyMaterial.every(
        (byte, index) => byte === input.successorContentKey[index],
      )
    ) {
      keyMaterial[31] = (keyMaterial[31] ?? 0) ^ 0xff;
    }
    const contentKeyCommitment = await deriveDocumentContentKeyCommitment({
      contentKey: keyMaterial,
      contentKeyEpoch: epoch,
      documentId: input.documentId,
    });
    entries.push(
      await verifyDocumentContentKeyKeyringEntry({
        documentId: input.documentId,
        entry: {
          contentKeyCommitment,
          contentKeyEpoch: epoch,
          keyMaterial,
        },
        expectedCommitment: contentKeyCommitment,
      }),
    );
  }
  return entries;
}

/**
 * A document content-key bundle sealed for another content-key epoch or key.
 * Each wrap binds its document and epoch, and the commitment binds both to
 * the key, so a fixture cannot relabel an existing bundle's epoch and still
 * expect it to open.
 */
export async function sealContentKeyBundle(input: {
  author?: DocumentCreateAuthor | undefined;
  bundle: DocumentContentKeyBundleResponse;
  contentKey: Uint8Array;
  contentKeyEpoch: number;
  projection: ContainerWriterProjectionResponse;
  secretKey: Uint8Array;
}): Promise<DocumentContentKeyBundleResponse> {
  const keks = await unwrapContainerKekPath({
    projection: input.projection,
    secretKey: input.secretKey,
    trustedLocalProjection: true,
  });
  const targets = await Promise.all(
    input.bundle.targets.map(async (target) => {
      const kek = keks.get(target.containerKeyEpochId);
      if (!kek) throw new Error("Fixture target KEK is unavailable");
      const wrapped = await wrapContentKeyToContainerPublicKey({
        binding: {
          kind: "Document",
          objectId: input.bundle.documentId,
          contentKeyEpoch: input.contentKeyEpoch,
          containerId: target.containerId,
          containerKeyEpochId: target.containerKeyEpochId,
        },
        containerKeyPublicKey: await deriveContainerKekWrappingPublicKey({
          containerId: target.containerId,
          keyMaterial: kek,
        }),
        contentKey: input.contentKey,
      });
      return {
        ...target,
        ...wrapped,
      };
    }),
  );
  const contentKeyCommitment = await deriveDocumentContentKeyCommitment({
    contentKey: input.contentKey,
    contentKeyEpoch: input.contentKeyEpoch,
    documentId: input.bundle.documentId,
  });
  if (!input.author) {
    return {
      ...input.bundle,
      contentKeyCommitment,
      contentKeyEpoch: input.contentKeyEpoch,
      targets,
    };
  }
  const openingContainerManifestHashes = targets.map(
    (target) => target.containerManifestHash,
  );
  const authorizingManifestHashes = input.projection.path.map(
    (entry) => entry.manifestHash,
  );
  if (input.contentKeyEpoch === 1) {
    return {
      ...input.bundle,
      contentKeyCommitment,
      contentKeyEpoch: 1,
      predecessorBridge: null,
      sealedKeyring: null,
      signedBundle: signEpoch1ContentKeyBundleForFixture({
        author: input.author,
        authorizingManifestHashes,
        contentKeyCommitment,
        documentId: input.bundle.documentId,
        linkSetManifestHash: input.bundle.linkSetManifestHash,
        openingContainerManifestHashes,
        organizationId: input.author.organizationId,
      }),
      targets,
    };
  }
  const priorEntries = await syntheticPredecessorEntries({
    contentKeyEpoch: input.contentKeyEpoch,
    documentId: input.bundle.documentId,
    successorContentKey: input.contentKey,
  });
  const artifacts = await sealRotatedDocumentContentKeyBundleArtifacts({
    author: input.author,
    authorizingManifestHashes,
    documentId: input.bundle.documentId,
    linkSetManifestHash: input.bundle.linkSetManifestHash,
    openingContainerManifestHashes,
    organizationId: input.author.organizationId,
    priorEntries,
    signedAt: "2026-12-04T00:00:00.000Z",
    successorContentKey: input.contentKey,
    successorEpoch: input.contentKeyEpoch,
  });
  return {
    ...input.bundle,
    contentKeyCommitment: artifacts.contentKeyCommitment,
    contentKeyEpoch: input.contentKeyEpoch,
    predecessorBridge: artifacts.predecessorBridge,
    sealedKeyring: artifacts.sealedKeyring,
    signedBundle: {
      ...artifacts.signedBundle,
      authorizingManifestHashes: [
        ...artifacts.signedBundle.authorizingManifestHashes,
      ],
      openingContainerManifestHashes: [
        ...artifacts.signedBundle.openingContainerManifestHashes,
      ],
    },
    targets,
  };
}

/** A materialized fixture's content key sealed again at its next epoch. */
export function sealNextContentKeyEpoch(fixture: {
  author?: DocumentCreateAuthor | undefined;
  contentKey: Uint8Array;
  projection: ContainerWriterProjectionResponse;
  secretKey: Uint8Array;
  writerProjection: { contentKeyBundle: DocumentContentKeyBundleResponse };
}): Promise<DocumentContentKeyBundleResponse> {
  const bundle = fixture.writerProjection.contentKeyBundle;
  return sealContentKeyBundle({
    author: fixture.author,
    bundle,
    contentKey: fixture.contentKey,
    contentKeyEpoch: bundle.contentKeyEpoch + 1,
    projection: fixture.projection,
    secretKey: fixture.secretKey,
  });
}
