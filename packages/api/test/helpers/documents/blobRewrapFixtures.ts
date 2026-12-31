import {
  type DocumentLinkAccessEventBody,
  type KeyingCanonicalJson,
  readKeyingCanonicalJson,
  type VerifiedContainerKekState,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  DocumentLinkSetMutationRequest,
} from "@tearleads/validators/request";
import { bindForTest, buildBind, stageBlob } from "../blobs/blobAttachmentKit";
import type { StoredContainerMutation } from "../containers/storedContainerMutation";
import { contentKeyEnvelopeFixture } from "../contentKeyEnvelope";
import {
  kekStateFromContainerResponse,
  type StoredRootFixture,
} from "../keyingWriterProjectionKit";
import { buildSignedDocumentContentKeyBundleArtifacts } from "../signedDocumentContentKeyBundleFixture";
import type { CreatedDocumentFixture } from "./documentAcknowledgementFixture";
import {
  buildDocumentLinkRequest,
  rootDocumentWithChild,
} from "./documentLinkMutation";

export function canonicalizeBlobWrapTarget<
  T extends { readonly wrappingMetadata: unknown },
>(
  target: T,
  label = "test wrap",
): Omit<T, "wrappingMetadata"> & {
  readonly wrappingMetadata: KeyingCanonicalJson;
} {
  return {
    ...target,
    wrappingMetadata: readKeyingCanonicalJson(target.wrappingMetadata, label),
  };
}

export function buildChildBlobWrapTarget<
  T extends {
    readonly containerId: string;
    readonly containerKeyEpoch: number;
    readonly containerKeyEpochId: string;
    readonly containerManifestHash: string;
    readonly wrappedKey: string;
  },
>(input: {
  readonly baseTarget: T;
  readonly child: { readonly containerId: string };
  readonly childKek: VerifiedContainerKekState;
  readonly wrapSeed: string;
}): T {
  return {
    ...input.baseTarget,
    containerId: input.child.containerId,
    containerKeyEpoch: input.childKek.containerKeyEpoch,
    containerKeyEpochId: input.childKek.containerKeyEpochId,
    containerManifestHash: input.childKek.accessManifestHash,
    wrappedKey: contentKeyEnvelopeFixture("Blob", input.wrapSeed).wrappedKey,
  };
}

export async function stageAndBindDocumentBlob(input: {
  readonly blobId?: string;
  readonly containerPath?: readonly AccessManifestBundleWire[];
  readonly document: CreatedDocumentFixture;
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
  readonly slotId?: string;
}) {
  const blobId = input.blobId ?? crypto.randomUUID();
  const stagedBlob = await stageBlob(input.owner, blobId);
  const { binding, request } = await buildBind({
    blobId,
    ...(input.containerPath === undefined
      ? {}
      : { containerPath: input.containerPath }),
    document: input.document,
    owner: input.owner,
    root: input.root,
    ...(input.slotId === undefined ? {} : { slotId: input.slotId }),
    stagedBlob,
  });
  await bindForTest({ blobId, owner: input.owner, request });
  const rawTarget = request.contentKeyBundle.targets[0];
  if (!rawTarget) throw new Error("Expected initial blob target");
  return {
    binding,
    blobId,
    rawTarget,
    request,
    rootTarget: canonicalizeBlobWrapTarget(rawTarget),
  };
}

export async function bindDocumentBlobWithChildRewrap(input: {
  readonly child: Pick<StoredContainerMutation, "containerId">;
  readonly childKek: VerifiedContainerKekState;
  readonly document: CreatedDocumentFixture;
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
  readonly slotId?: string;
  readonly wrapSeed: string;
}) {
  const bound = await stageAndBindDocumentBlob({
    document: input.document,
    owner: input.owner,
    root: input.root,
    ...(input.slotId === undefined ? {} : { slotId: input.slotId }),
  });
  const childTarget = buildChildBlobWrapTarget({
    baseTarget: bound.rootTarget,
    child: input.child,
    childKek: input.childKek,
    wrapSeed: input.wrapSeed,
  });
  return {
    ...bound,
    childTarget,
    rewrap: {
      blobId: bound.blobId,
      contentKeyEpoch: 1,
      targets: [bound.rootTarget, childTarget],
    },
  };
}

export async function setupRootChildBlobRewrap(wrapSeed: string) {
  const {
    child,
    createdDocument: document,
    owner,
    root,
  } = await rootDocumentWithChild();
  const childKek = await kekStateFromContainerResponse(child);
  const bound = await bindDocumentBlobWithChildRewrap({
    child,
    childKek,
    document,
    owner,
    root,
    wrapSeed,
  });
  return { ...bound, child, childKek, document, owner, root };
}

export function buildLinkRequestWithBlobRewrap(input: {
  readonly blobId: string;
  readonly child: StoredContainerMutation;
  readonly document: CreatedDocumentFixture;
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
  readonly targets: DocumentLinkAccessEventBody["blobRewraps"][number]["targets"];
}) {
  return buildDocumentLinkRequest({
    blobRewraps: [
      {
        blobId: input.blobId,
        contentKeyEpoch: 1,
        targets: [...input.targets],
      },
    ],
    child: input.child,
    createdDocument: input.document,
    owner: input.owner,
    root: input.root,
  });
}

export async function buildRotatedLinkContentKeyBundle(input: {
  readonly documentId: string;
  readonly linkRequest: DocumentLinkSetMutationRequest;
  readonly nextEpoch: number;
  readonly organizationId: string;
  readonly owner: TestUser;
}) {
  const rotatedArtifacts = await buildSignedDocumentContentKeyBundleArtifacts({
    authorizingManifestHashes:
      input.linkRequest.authorizingContainerPathRefs.flatMap((path) =>
        path.map((ref) => ref.manifestHash),
      ),
    contentKeyEpoch: input.nextEpoch,
    documentId: input.documentId,
    linkSetManifestHash: input.linkRequest.contentKeyBundle.linkSetManifestHash,
    openingContainerManifestHashes:
      input.linkRequest.contentKeyBundle.targets.map(
        (target) => target.containerManifestHash,
      ),
    organizationId: input.organizationId,
    signer: input.owner,
  });
  return {
    ...input.linkRequest,
    contentKeyBundle: {
      ...input.linkRequest.contentKeyBundle,
      ...rotatedArtifacts,
      contentKeyEpoch: input.nextEpoch,
    },
  };
}
