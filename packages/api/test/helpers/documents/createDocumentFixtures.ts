import {
  computeDocumentContentKeyTargetHash,
  type VerifiedContainerKekState,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  DocumentCreateRequest,
} from "@tearleads/validators/request";
import { buildMetadataDocumentCreateRequest } from "../containers/containerCreateRequests";
import { buildChildCreateRequest } from "../containers/containerMutationArtifactKit";
import { contentKeyEnvelopeFixture } from "../contentKeyEnvelope";
import {
  createFirstUpdateSyncRequest,
  createSignedDocumentSyncRequest,
  type DeclaredSpan,
} from "../documentUpdateRequests";
import {
  createDocumentRequest,
  type StoredRootFixture,
} from "../keyingWriterProjectionKit";
import { buildSignedDocumentContentKeyBundleArtifacts } from "../signedDocumentContentKeyBundleFixture";
import type { CreatedDocumentFixture } from "./documentAcknowledgementFixture";

/** A create whose seed is a signed update holding the new document's content. */
export async function createSeededDocumentRequest(input: {
  readonly contentKeyCommitment?: string;
  /** Reuses an existing create request (e.g. to retry the same document ID and event). */
  readonly create?: DocumentCreateRequest;
  readonly declaredSpan?: DeclaredSpan;
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
  /** Signs the seed's update against these targets instead of the create's. */
  readonly signedTargetHash?: string;
}): Promise<{
  readonly documentId: string;
  readonly request: DocumentCreateRequest;
  readonly updateId: string;
}> {
  const create =
    input.create ??
    (await createDocumentRequest({
      owner: input.owner,
      root: input.root,
    }));
  const documentId = String(Reflect.get(create.event, "objectId"));
  // The seed is signed against the create's own manifest and key bundle.
  const planned = {
    accessManifest: { state: create.event },
    contentKeyBundle: create.contentKeyBundle,
    id: documentId,
  } as unknown as CreatedDocumentFixture;
  const { request: seed, updateId } = await createSignedDocumentSyncRequest({
    ...(input.contentKeyCommitment === undefined
      ? {}
      : { contentKeyCommitment: input.contentKeyCommitment }),
    created: planned,
    ...(input.declaredSpan === undefined
      ? {}
      : { declaredSpan: input.declaredSpan }),
    owner: input.owner,
    root: input.root,
    ...(input.signedTargetHash === undefined
      ? {}
      : {
          contentKeyBundle: {
            ...planned.contentKeyBundle,
            targetHash: input.signedTargetHash,
          },
        }),
  });
  const [update] = seed.outgoingUpdates;
  if (!update) throw new Error("Expected a seed update");
  return {
    documentId,
    request: { ...create, initialSync: { outgoingUpdates: [update] } },
    updateId,
  };
}

export async function createPlannedMetadataDocumentSeed(input: {
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
}) {
  const container = await buildChildCreateRequest({
    root: input.root,
    signer: input.owner,
  });
  const containerId = String(Reflect.get(container.event, "objectId"));
  const metadataDocument = await buildMetadataDocumentCreateRequest({
    containerId,
    containerRequest: container,
    parent: input.root.bundle,
    signer: input.owner,
  });
  const document = {
    accessManifest: { state: metadataDocument.event },
    contentKeyBundle: metadataDocument.contentKeyBundle,
    id: String(Reflect.get(metadataDocument.event, "objectId")),
  } as unknown as CreatedDocumentFixture;
  const seed = await createFirstUpdateSyncRequest({
    authorizingContainerPathRefs: metadataDocument.targetContainerPathRefs
      ? [metadataDocument.targetContainerPathRefs]
      : undefined,
    document,
    owner: input.owner,
    root: input.root,
  });
  return { container, containerId, document, metadataDocument, seed };
}

export async function buildRotatedRootSyncRequest(input: {
  readonly created: CreatedDocumentFixture;
  readonly envelopeSeed: string;
  readonly organizationId: string;
  readonly owner: TestUser;
  readonly rotatedRoot: {
    readonly bundle: AccessManifestBundleWire;
    readonly kekState: VerifiedContainerKekState;
  };
}) {
  const nextEpoch = input.created.contentKeyEpoch + 1;
  const target = {
    containerId: input.rotatedRoot.kekState.containerId,
    containerKeyEpoch: input.rotatedRoot.kekState.containerKeyEpoch,
    containerKeyEpochId: input.rotatedRoot.kekState.containerKeyEpochId,
    containerManifestHash: input.rotatedRoot.bundle.manifestHash,
  };
  const nextTargetHash = await computeDocumentContentKeyTargetHash([target]);
  const signedBundle = await buildSignedDocumentContentKeyBundleArtifacts({
    authorizingManifestHashes: [input.rotatedRoot.bundle.manifestHash],
    contentKeyEpoch: nextEpoch,
    documentId: input.created.id,
    linkSetManifestHash: input.created.manifestHash,
    openingContainerManifestHashes: [input.rotatedRoot.bundle.manifestHash],
    organizationId: input.organizationId,
    signer: input.owner,
  });
  const contentKeyBundle = {
    ...signedBundle,
    contentKeyEpoch: nextEpoch,
    documentId: input.created.id,
    linkSetManifestHash: input.created.manifestHash,
    targetHash: nextTargetHash,
    targets: [
      {
        ...target,
        ...contentKeyEnvelopeFixture("Document", input.envelopeSeed),
      },
    ],
  };
  const signed = await createSignedDocumentSyncRequest({
    authorizingContainerPathRefs: [
      [
        {
          containerId: input.rotatedRoot.kekState.containerId,
          manifestHash: input.rotatedRoot.bundle.manifestHash,
        },
      ],
    ],
    contentKeyBundle,
    contentKeyCommitment: signedBundle.contentKeyCommitment,
    created: input.created,
    includeContentKeyBundle: true,
    owner: input.owner,
    root: input.rotatedRoot,
  });
  return { ...signed, contentKeyBundle, nextTargetHash };
}

export function buildMalformedContentKeyEnvelopes<
  T extends {
    readonly wrappedKey: string;
    readonly wrappingMetadata: Record<string, unknown>;
  },
>(
  kind: "Blob" | "Document",
  target: T,
): ReadonlyArray<{ readonly envelope: T; readonly expected: string }> {
  return [
    {
      envelope: { ...target, wrappingMetadata: { suite: "test-wrap" } },
      expected: `${kind} content-key target metadata must contain exactly`,
    },
    {
      envelope: {
        ...target,
        wrappingMetadata: { ...target.wrappingMetadata, suite: "test-wrap" },
      },
      expected: `${kind} content-key target uses an unknown suite`,
    },
    {
      envelope: {
        ...target,
        wrappingMetadata: { ...target.wrappingMetadata, kemCipherText: "AA==" },
      },
      expected: `${kind} content-key target KEM ciphertext has an invalid encoded length`,
    },
    {
      envelope: { ...target, wrappedKey: "AA==" },
      expected: `${kind} content-key target wrapped key has an invalid encoded length`,
    },
    {
      envelope: { ...target, wrappedKey: `${target.wrappedKey}\n` },
      expected: `${kind} content-key target wrapped key has an invalid encoded length`,
    },
  ];
}
