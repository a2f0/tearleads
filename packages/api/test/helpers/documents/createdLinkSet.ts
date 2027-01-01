import {
  computeAccessManifestHash,
  computeDocumentContentKeyTargetHash,
  type DocumentContentKeyTarget,
  type DocumentLinkAccessEventBody,
  deriveDocumentLinkSetManifest,
} from "@tearleads/crypto";

/** The body of the event that creates a document in `target`'s container. */
export function createdDocumentBody(
  target: DocumentContentKeyTarget,
): DocumentLinkAccessEventBody {
  return {
    blobRewraps: [],
    eventType: "document.link",
    containerId: target.containerId,
    containerManifestHash: target.containerManifestHash,
  };
}

/** The manifest and key target of a document its first event links to `target`. */
export async function createdDocumentLinkSet(
  created: {
    readonly documentId: string;
    readonly eventHash: string;
    readonly organizationId: string;
  },
  target: DocumentContentKeyTarget,
) {
  const manifest = await deriveDocumentLinkSetManifest({
    ...created,
    version: 1,
    epoch: 1,
    previousManifestHash: null,
    linkedContainerIds: [target.containerId],
  });
  return {
    manifest,
    manifestHash: await computeAccessManifestHash(manifest),
    targetHash: await computeDocumentContentKeyTargetHash([target]),
  };
}
