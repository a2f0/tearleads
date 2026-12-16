import {
  computeAccessEventBodyHash,
  type DocumentPurgeAccessEventBody,
  KeyingVerificationError,
  readKeyingCanonicalJson,
  signAccessEvent,
  type UnsignedAccessEvent,
} from "@tearleads/crypto";
import type { DocumentPurgeRequest } from "@tearleads/validators/request";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import {
  containerPathRefs,
  readLinkedContainerIdsFromDocumentManifest,
} from "../../../data/documents/shared/projection";
import {
  assertDocumentManifestBundleConsistent,
  readManifestContainerId,
} from "../../../data/documents/shared/readers";
import type { DocumentCreateAuthor } from "../../../data/documents/shared/types";
import { readCanonicalRecord } from "../../../data/keying/canonicalJson";
import { documentContainerProjections } from "../../../data/keyingProjectionVerification/document/documentContainerProjections";
import {
  assertSubtreePurgePath,
  type SubtreePurgeRoot,
} from "./subtreePurgeScope";

export async function buildDocumentPurgeRequest(input: {
  readonly author: DocumentCreateAuthor;
  readonly expectedSubtreeRoot?: SubtreePurgeRoot | undefined;
  readonly eventId?: string | undefined;
  readonly signedAt?: string | undefined;
  readonly writerProjection: DocumentWriterProjectionResponse;
}): Promise<DocumentPurgeRequest> {
  const identity = await assertDocumentManifestBundleConsistent({
    bundle: input.writerProjection.documentManifest,
    label: "Document purge predecessor",
  });
  if (identity.documentId !== input.writerProjection.documentId) {
    throw new Error("Document purge projection identity mismatch");
  }
  if (identity.organizationId !== input.author.organizationId) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "Document purge author organization mismatch",
    );
  }
  const linkedContainerIds = readLinkedContainerIdsFromDocumentManifest(
    input.writerProjection,
  );
  if (linkedContainerIds.length !== 1) {
    throw new Error("Document purge requires exactly one linked container");
  }
  const [containerId] = linkedContainerIds;
  const authorizingProjection = documentContainerProjections(
    input.writerProjection,
  ).find((projection) => {
    const leaf = projection.path.at(-1);
    return leaf && readManifestContainerId(leaf) === containerId;
  });
  const containerManifestHash =
    authorizingProjection?.path.at(-1)?.manifestHash;
  if (!authorizingProjection || !containerId || !containerManifestHash) {
    throw new Error("Document purge authorization path is unavailable");
  }
  assertSubtreePurgePath(authorizingProjection.path, input.expectedSubtreeRoot);
  const authorizingContainerManifestHashes = authorizingProjection.path.map(
    (bundle) => bundle.manifestHash,
  );
  const body: DocumentPurgeAccessEventBody = {
    authorizingContainerManifestHashes,
    containerId,
    containerManifestHash,
    documentManifestHash: input.writerProjection.documentManifest.manifestHash,
    eventType: "document.purge",
  };
  const unsignedEvent: UnsignedAccessEvent = {
    version: 1,
    eventId: input.eventId ?? crypto.randomUUID(),
    eventType: "document.purge",
    objectKind: "document",
    objectId: input.writerProjection.documentId,
    organizationId: input.author.organizationId,
    previousManifestHash: input.writerProjection.documentManifest.manifestHash,
    dependencyManifestHashes: authorizingContainerManifestHashes,
    bodyHash: await computeAccessEventBodyHash(
      readKeyingCanonicalJson(body, "Document purge body"),
    ),
    signerUserId: input.author.signerUserId,
    signerDeviceId: input.author.signerDeviceId,
    signerKeyFingerprint: input.author.signerKeyFingerprint,
    signedAt: input.signedAt ?? new Date().toISOString(),
  };
  const event = await signAccessEvent(
    unsignedEvent,
    input.author.signerPrivateKey,
  );

  return {
    authorizingContainerPathRefs: containerPathRefs(authorizingProjection.path),
    body: readCanonicalRecord(body, "Document purge body"),
    event: readCanonicalRecord(event, "Document purge event"),
  };
}
