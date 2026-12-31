import { expect } from "bun:test";
import type {
  DocumentAccessEventBody,
  DocumentLinkAccessEventBody,
  DocumentLinkSetManifestState,
} from "@tearleads/crypto";
import {
  computeAccessManifestHash,
  computeDocumentContentKeyTargetHash,
  deriveDocumentLinkSetManifest,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  DocumentLinkSetMutationRequest,
} from "@tearleads/validators/request";
import {
  type DocumentLinkSetMutationResponse,
  isDocumentLinkSetMutationResponse,
} from "@tearleads/validators/response";
import { uniqueManifestHashes } from "../containers/containerEventWire";
import { containerManifestRefs } from "../containers/containerManifestRefs";
import { postJson } from "../containers/containerMutationRoutes";
import type { StoredContainerMutation } from "../containers/storedContainerMutation";
import { contentKeyEnvelopeFixture } from "../contentKeyEnvelope";
import { createChildContainer } from "../keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  asVerifiedContainerManifest,
  createDocument,
  createSignedAccessEvent,
  kekStateFromContainerResponse,
  registeredRoot,
  type StoredRootFixture,
} from "../keyingWriterProjectionKit";
import { rememberRequestManifest } from "../requestManifests";
import { buildSignedDocumentContentKeyBundleArtifacts } from "../signedDocumentContentKeyBundleFixture";
import {
  type CreatedDocumentFixture,
  type LinkedDocumentFixture,
  withDocumentMutationArtifacts,
} from "./documentAcknowledgementFixture";

/** Posts a signed link or unlink as `owner`, expecting the committed link set. */
export async function commitDocumentLinkSet(input: {
  readonly documentId: string;
  readonly operation: "link" | "unlink";
  readonly owner: TestUser;
  readonly request: DocumentLinkSetMutationRequest;
}): Promise<DocumentLinkSetMutationResponse> {
  const response = await postJson({
    path: `/documents/${input.documentId}/${input.operation}`,
    request: input.request,
    token: input.owner.token,
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const body: unknown = await response.json();
  if (!isDocumentLinkSetMutationResponse(body)) {
    throw new Error(
      `Expected a document link set response: ${JSON.stringify(body)}`,
    );
  }
  return body;
}

interface ChildLinkFixture {
  readonly child: StoredContainerMutation;
  readonly createdDocument: CreatedDocumentFixture;
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
}

/** A fresh owner's root, one child container, then a document in the root. */
export async function rootDocumentWithChild(): Promise<ChildLinkFixture> {
  const { owner, root } = await registeredRoot();
  const child = await createChildContainer({ parent: root, signer: owner });
  const createdDocument = await createDocument({ owner, root });
  return { child, createdDocument, owner, root };
}

/** Links the document to the child as its owner and expects it to commit. */
export async function linkDocumentToChild(input: ChildLinkFixture): Promise<{
  readonly linkRequest: DocumentLinkSetMutationRequest;
  readonly linkedDocument: LinkedDocumentFixture;
}> {
  const linkRequest = await buildDocumentLinkRequest(input);
  const linked = await commitDocumentLinkSet({
    documentId: input.createdDocument.id,
    operation: "link",
    owner: input.owner,
    request: linkRequest,
  });
  return {
    linkRequest,
    linkedDocument: withDocumentMutationArtifacts(linkRequest, linked),
  };
}

/** Posts an unlink request for the document as `owner`. */
export function postDocumentUnlink(
  owner: TestUser,
  documentId: string,
  request: unknown,
): Promise<Response> {
  return postJson({
    path: `/documents/${documentId}/unlink`,
    request,
    token: owner.token,
  });
}

async function signAndDeriveLinkSetManifest(input: {
  readonly body: DocumentAccessEventBody;
  readonly dependencyBundles: readonly AccessManifestBundleWire[];
  readonly documentId: string;
  readonly fallbackEpoch: number;
  readonly linkedContainerIds: readonly string[];
  readonly organizationId: string;
  readonly owner: TestUser;
  readonly previousManifestHash: string;
  readonly previousState: Record<string, unknown>;
}) {
  const event = await createSignedAccessEvent({
    body: input.body,
    dependencyManifestHashes: uniqueManifestHashes(input.dependencyBundles),
    objectId: input.documentId,
    objectKind: "document",
    organizationId: input.organizationId,
    previousManifestHash: input.previousManifestHash,
    signer: input.owner,
  });
  const previousEpoch = Reflect.get(input.previousState, "epoch");
  const state: DocumentLinkSetManifestState = {
    version: 1,
    documentId: input.documentId,
    organizationId: input.organizationId,
    epoch:
      typeof previousEpoch === "number"
        ? Number(previousEpoch) + 1
        : input.fallbackEpoch,
    previousManifestHash: input.previousManifestHash,
    eventHash: event.eventHash,
    linkedContainerIds: [...input.linkedContainerIds],
  };
  const manifest = await deriveDocumentLinkSetManifest(state);
  const manifestHash = await computeAccessManifestHash(manifest);
  return { event, manifest, manifestHash, state };
}

export async function buildDocumentLinkRequest(input: {
  readonly blobRewraps?: DocumentLinkAccessEventBody["blobRewraps"];
  readonly authorizingContainerPath?:
    | readonly AccessManifestBundleWire[]
    | undefined;
  readonly child: StoredContainerMutation;
  readonly createdDocument: CreatedDocumentFixture;
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
}): Promise<DocumentLinkSetMutationRequest> {
  const childBundle = await accessManifestFromContainerResponse(input.child);
  const childKek = await kekStateFromContainerResponse(input.child);
  const previousState = input.createdDocument.accessManifest.state;
  const documentId = input.createdDocument.id;
  const organizationId = asVerifiedContainerManifest(input.root.bundle).state
    .organizationId;
  const authorizingContainerPath = input.authorizingContainerPath ?? [
    input.root.bundle,
  ];
  const body: DocumentLinkAccessEventBody = {
    blobRewraps: input.blobRewraps ?? [],
    eventType: "document.link",
    containerId: input.child.containerId,
    containerManifestHash: childBundle.manifestHash,
  };
  const previousLinked = Reflect.get(previousState, "linkedContainerIds");
  const { event, manifest, manifestHash } = await signAndDeriveLinkSetManifest({
    body,
    dependencyBundles: [
      ...authorizingContainerPath,
      input.root.bundle,
      childBundle,
    ],
    documentId,
    fallbackEpoch: 2,
    linkedContainerIds: [
      ...new Set([
        ...(Array.isArray(previousLinked) ? (previousLinked as string[]) : []),
        input.child.containerId,
      ]),
    ],
    organizationId,
    owner: input.owner,
    previousManifestHash: input.createdDocument.manifestHash,
    previousState,
  });
  const targets = [
    ...input.createdDocument.documentKekTargets.targets.map((target) => ({
      containerId: String(Reflect.get(target, "containerId")),
      containerManifestHash: String(
        Reflect.get(target, "containerManifestHash"),
      ),
      containerKeyEpochId: String(Reflect.get(target, "containerKeyEpochId")),
      containerKeyEpoch: Number(Reflect.get(target, "containerKeyEpoch")),
    })),
    {
      containerId: input.child.containerId,
      containerManifestHash: childBundle.manifestHash,
      containerKeyEpochId: childKek.containerKeyEpochId,
      containerKeyEpoch: childKek.containerKeyEpoch,
    },
  ];
  const targetHash = await computeDocumentContentKeyTargetHash(targets);

  return rememberRequestManifest(
    {
      event: event.event as unknown as Record<string, unknown>,
      body: body as unknown as Record<string, unknown>,
      expectedManifestHash: manifestHash,
      targetContainerPathRefs: [
        {
          containerId: input.root.kekState.containerId,
          manifestHash: input.root.bundle.manifestHash,
        },
        {
          containerId: input.child.containerId,
          manifestHash: childBundle.manifestHash,
        },
      ],
      authorizingContainerPathRefs: [
        containerManifestRefs(authorizingContainerPath),
      ],
      contentKeyBundle: {
        contentKeyCommitment:
          input.createdDocument.contentKeyBundle.contentKeyCommitment,
        contentKeyEpoch: input.createdDocument.contentKeyEpoch,
        linkSetManifestHash: manifestHash,
        targetHash,
        targets: [
          ...input.createdDocument.contentKeyBundle.targets,
          {
            containerId: input.child.containerId,
            containerManifestHash: childBundle.manifestHash,
            containerKeyEpochId: childKek.containerKeyEpochId,
            containerKeyEpoch: childKek.containerKeyEpoch,
            ...contentKeyEnvelopeFixture(
              "Document",
              `document-key:${documentId}:child`,
            ),
          },
        ],
      },
    },
    manifest,
  );
}

export async function buildDocumentUnlinkRequest(input: {
  readonly blobRewraps?: DocumentLinkAccessEventBody["blobRewraps"];
  readonly child: StoredContainerMutation;
  /** The rotated epoch's commitment; defaults to the fixture's. */
  readonly contentKeyCommitment?: string | undefined;
  readonly linkedDocument: LinkedDocumentFixture;
  readonly owner: TestUser;
  readonly remainingContainer?: StoredRootFixture | undefined;
  readonly remainingContainerPath?:
    | readonly AccessManifestBundleWire[]
    | undefined;
  readonly root: StoredRootFixture;
  readonly unlinkedContainer?: StoredRootFixture | undefined;
  readonly unlinkedContainerPath?:
    | readonly AccessManifestBundleWire[]
    | undefined;
}): Promise<DocumentLinkSetMutationRequest> {
  const childBundle = await accessManifestFromContainerResponse(input.child);
  const childKek = await kekStateFromContainerResponse(input.child);
  const childFixture: StoredRootFixture = {
    bundle: childBundle,
    kekState: childKek,
    principalPolicies: input.root.principalPolicies,
  };
  const unlinkedContainer = input.unlinkedContainer ?? childFixture;
  const unlinkedContainerPath = input.unlinkedContainerPath ?? [
    input.root.bundle,
    childBundle,
  ];
  const remainingContainer = input.remainingContainer ?? input.root;
  const remainingContainerPath = input.remainingContainerPath ?? [
    input.root.bundle,
  ];
  const documentId = input.linkedDocument.id;
  const organizationId = asVerifiedContainerManifest(input.root.bundle).state
    .organizationId;
  const body: DocumentAccessEventBody = {
    blobRewraps: input.blobRewraps ?? [],
    eventType: "document.unlink",
    containerId: unlinkedContainer.kekState.containerId,
    containerManifestHash: unlinkedContainer.bundle.manifestHash,
  };
  const { event, manifest, manifestHash, state } =
    await signAndDeriveLinkSetManifest({
      body,
      dependencyBundles: [...unlinkedContainerPath, ...remainingContainerPath],
      documentId,
      fallbackEpoch: 3,
      linkedContainerIds: [remainingContainer.kekState.containerId],
      organizationId,
      owner: input.owner,
      previousManifestHash: input.linkedDocument.manifestHash,
      previousState: input.linkedDocument.accessManifest.state,
    });
  const remainingTarget = {
    containerId: remainingContainer.kekState.containerId,
    containerManifestHash: remainingContainer.bundle.manifestHash,
    containerKeyEpochId: remainingContainer.kekState.containerKeyEpochId,
    containerKeyEpoch: remainingContainer.kekState.containerKeyEpoch,
  };
  const targetHash = await computeDocumentContentKeyTargetHash([
    remainingTarget,
  ]);
  const contentKeyEpoch = input.linkedDocument.contentKeyEpoch + 1;
  const bundleArtifacts = await buildSignedDocumentContentKeyBundleArtifacts({
    authorizingManifestHashes: remainingContainerPath.map(
      (bundle) => bundle.manifestHash,
    ),
    contentKeyCommitment: input.contentKeyCommitment,
    contentKeyEpoch,
    documentId,
    linkSetManifestHash: manifestHash,
    openingContainerManifestHashes: [remainingTarget.containerManifestHash],
    organizationId: state.organizationId,
    signer: input.owner,
  });

  return rememberRequestManifest(
    {
      event: event.event as unknown as Record<string, unknown>,
      body: body as unknown as Record<string, unknown>,
      expectedManifestHash: manifestHash,
      targetContainerPathRefs: containerManifestRefs(unlinkedContainerPath),
      authorizingContainerPathRefs: [
        containerManifestRefs(remainingContainerPath),
      ],
      contentKeyBundle: {
        ...bundleArtifacts,
        contentKeyEpoch,
        linkSetManifestHash: manifestHash,
        targetHash,
        targets: [
          {
            ...remainingTarget,
            ...contentKeyEnvelopeFixture(
              "Document",
              `document-key:${documentId}:rotated-${remainingTarget.containerId}`,
            ),
          },
        ],
      },
    },
    manifest,
  );
}
