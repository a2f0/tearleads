import {
  computeAccessEventBodyHash,
  computeAccessEventHash,
  computeAccessManifestHash,
  computeDocumentContentKeyTargetHash,
  type DocumentLinkAccessEventBody,
  type DocumentLinkSetManifestState,
  deriveDocumentLinkSetManifest,
  readKeyingCanonicalJson,
  signAccessEvent,
  signDocumentContentKeyBundle,
  type UnsignedAccessEvent,
} from "@tearleads/crypto";
import { readCanonicalRecord } from "../../keying/canonicalJson";
import {
  containerPathRefs,
  deriveDocumentCreateTargets,
  mergeTargetEnvelopes,
} from "./projection";
import { sortDocumentTargets, uniqueSortedStrings } from "./readers";
import type { BuildDocumentCreatePlanInput, DocumentCreatePlan } from "./types";

function buildCreateContentKeyBundleArtifacts(input: {
  readonly author: BuildDocumentCreatePlanInput["author"];
  readonly authorizingManifestHashes: readonly string[];
  readonly contentKeyCommitment: string;
  readonly contentKeyEpoch: number;
  readonly documentId: string;
  readonly linkSetManifestHash: string;
  readonly openingContainerManifestHash: string;
  readonly organizationId: string;
  readonly signedAt: string;
}) {
  if (input.contentKeyEpoch !== 1) {
    throw new Error("Document create must open content-key epoch 1");
  }
  const signedBundle = signDocumentContentKeyBundle(
    {
      version: 1,
      documentId: input.documentId,
      organizationId: input.organizationId,
      linkSetManifestHash: input.linkSetManifestHash,
      openingContainerManifestHashes: [input.openingContainerManifestHash],
      authorizingManifestHashes: [...input.authorizingManifestHashes],
      contentKeyEpoch: 1,
      contentKeyCommitment: input.contentKeyCommitment,
      predecessorBridgeHash: null,
      sealedKeyringHash: null,
      signerUserId: input.author.signerUserId,
      signerDeviceId: input.author.signerDeviceId,
      signerKeyFingerprint: input.author.signerKeyFingerprint,
      signedAt: input.signedAt,
    },
    input.author.signerPrivateKey,
  );
  return {
    contentKeyArtifacts: {
      predecessorBridge: null,
      sealedKeyring: null,
      signedBundle,
    },
    wireSignedBundle: {
      ...signedBundle,
      authorizingManifestHashes: [...signedBundle.authorizingManifestHashes],
      openingContainerManifestHashes: [
        ...signedBundle.openingContainerManifestHashes,
      ],
    },
  };
}

async function buildDocumentCreateAccessEvent(input: {
  readonly author: BuildDocumentCreatePlanInput["author"];
  readonly containerPath: BuildDocumentCreatePlanInput["containerProjection"]["path"];
  readonly documentId: string;
  readonly eventId: string;
  readonly organizationId: string;
  readonly signedAt: string;
  readonly targetContainerId: string;
  readonly targetContainerManifestHash: string;
}) {
  const body: DocumentLinkAccessEventBody = {
    blobRewraps: [],
    eventType: "document.link",
    containerId: input.targetContainerId,
    containerManifestHash: input.targetContainerManifestHash,
  };
  const bodyHash = await computeAccessEventBodyHash(
    readKeyingCanonicalJson(body, "Document create body"),
  );
  const dependencyManifestHashes = uniqueSortedStrings(
    input.containerPath.map((bundle) => bundle.manifestHash),
  );
  const unsignedEvent: UnsignedAccessEvent = {
    version: 1,
    eventId: input.eventId,
    eventType: "document.link",
    objectKind: "document",
    objectId: input.documentId,
    organizationId: input.organizationId,
    previousManifestHash: null,
    dependencyManifestHashes,
    bodyHash,
    signerUserId: input.author.signerUserId,
    signerDeviceId: input.author.signerDeviceId,
    signerKeyFingerprint: input.author.signerKeyFingerprint,
    signedAt: input.signedAt,
  };
  const event = await signAccessEvent(
    unsignedEvent,
    input.author.signerPrivateKey,
  );
  const eventHash = await computeAccessEventHash(event);
  return { body, dependencyManifestHashes, event, eventHash };
}

export async function buildDocumentCreatePlan({
  author,
  containerProjection,
  contentKeyCommitment,
  contentKeyEpoch = 1,
  documentId = crypto.randomUUID(),
  eventId = crypto.randomUUID(),
  signedAt = new Date().toISOString(),
  targetEnvelopes,
}: BuildDocumentCreatePlanInput): Promise<DocumentCreatePlan> {
  // The document belongs to its container's organization, not the author's. A
  // member authoring a document under another org's shared container creates a
  // document owned by that org; the author supplies only the signer identity.
  const organizationId = containerProjection.organizationId;

  const targets = deriveDocumentCreateTargets(containerProjection);
  const targetEnvelopesForRequest = mergeTargetEnvelopes(
    targets,
    targetEnvelopes,
  );
  const targetContainerManifestHash = targets[0]?.containerManifestHash;
  const targetContainerId = targets[0]?.containerId;
  if (!targetContainerManifestHash || !targetContainerId) {
    throw new Error("Document create target is unavailable");
  }
  const { body, dependencyManifestHashes, event, eventHash } =
    await buildDocumentCreateAccessEvent({
      author,
      containerPath: containerProjection.path,
      documentId,
      eventId,
      organizationId,
      signedAt,
      targetContainerId,
      targetContainerManifestHash,
    });
  const state: DocumentLinkSetManifestState = {
    version: 1,
    documentId,
    organizationId,
    epoch: 1,
    previousManifestHash: null,
    eventHash,
    linkedContainerIds: [targetContainerId],
  };
  const manifest = await deriveDocumentLinkSetManifest(state);
  const manifestHash = await computeAccessManifestHash(manifest);
  const targetHash = await computeDocumentContentKeyTargetHash(targets);
  const { contentKeyArtifacts, wireSignedBundle } =
    buildCreateContentKeyBundleArtifacts({
      author,
      authorizingManifestHashes: dependencyManifestHashes,
      contentKeyCommitment,
      contentKeyEpoch,
      documentId,
      linkSetManifestHash: manifestHash,
      openingContainerManifestHash: targetContainerManifestHash,
      organizationId,
      signedAt,
    });

  return {
    body,
    contentKeyArtifacts,
    documentId,
    event,
    eventHash,
    manifest,
    manifestHash,
    request: {
      event: readCanonicalRecord(event, "Document create event"),
      body: readCanonicalRecord(body, "Document create body"),
      // The API derives the initial manifest; the request commits to it by
      // hash.
      expectedManifestHash: manifestHash,
      targetContainerPathRefs: containerPathRefs(containerProjection.path),
      contentKeyBundle: {
        contentKeyCommitment,
        contentKeyEpoch,
        linkSetManifestHash: manifestHash,
        predecessorBridge: null,
        sealedKeyring: null,
        signedBundle: wireSignedBundle,
        targetHash,
        targets: targetEnvelopesForRequest,
      },
    },
    state,
    targetHash,
    targets: sortDocumentTargets(targets),
  };
}
