import { KeyingVerificationError } from "@tearleads/crypto";
import type {
  AccessManifestBundleWireResponse,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import {
  readAccessEvent,
  readAccessManifest,
} from "../../../keyingProjectionVerification/readers";
import { readDocumentLinkSetManifestState } from "../manifestBundleReaders";

const LABEL = "Document create conflict";

/**
 * The bundle of the served document's create: the manifest with no
 * predecessor that the served head descends from.
 *
 * The create is located by walking the served head's predecessor chain, not by
 * scanning the history for any parentless manifest: the history is
 * server-supplied, so a dishonest server could splice in a genesis this user
 * signed for a different document. Every manifest on the chain must also name
 * the requested document.
 */
function readDocumentCreateBundle(
  documentId: string,
  writerProjection: DocumentWriterProjectionResponse,
): AccessManifestBundleWireResponse {
  const historyByHash = new Map(
    writerProjection.documentManifestHistory.map((bundle) => [
      bundle.manifestHash,
      bundle,
    ]),
  );
  const visited = new Set<string>();
  let bundle = writerProjection.documentManifest;
  for (;;) {
    const manifest = readAccessManifest(bundle.manifest, `${LABEL} manifest`);
    if (
      manifest.objectKind !== "document" ||
      manifest.objectId !== documentId
    ) {
      throw new KeyingVerificationError(
        "object_mismatch",
        `${LABEL} manifest chain names another document`,
      );
    }
    if (manifest.previousManifestHash === null) return bundle;
    if (visited.has(bundle.manifestHash)) {
      throw new KeyingVerificationError(
        "invalid_shape",
        `${LABEL} manifest history is cyclic`,
      );
    }
    visited.add(bundle.manifestHash);
    const previous = historyByHash.get(manifest.previousManifestHash);
    if (!previous) {
      throw new KeyingVerificationError(
        "invalid_shape",
        `${LABEL} does not expose its create event`,
      );
    }
    bundle = previous;
  }
}

/** What a served document's create states, before any signature check. */
interface ServedDocumentCreate {
  /** The containers the create linked the document into. */
  readonly linkedContainerIds: readonly string[];
  readonly organizationId: string;
  readonly signerUserId: string;
}

/**
 * Reads the create the served head descends from: who signed it, in which
 * organization, and into which containers. Nothing here is verified.
 */
export function readServedDocumentCreate(
  documentId: string,
  writerProjection: DocumentWriterProjectionResponse,
): ServedDocumentCreate {
  const create = readDocumentCreateBundle(documentId, writerProjection);
  const state = readDocumentLinkSetManifestState(
    create.state,
    `${LABEL} create state`,
  );
  return {
    linkedContainerIds: state.linkedContainerIds,
    organizationId: state.organizationId,
    signerUserId: readAccessEvent(create.event.event, `${LABEL} create event`)
      .signerUserId,
  };
}

/**
 * A retry after a lost create response can only recover the local user's own
 * create: the server serves whatever document holds the stable id we minted,
 * and an honest server only ever committed ours under it. A create event signed
 * by anyone else is a foreign document colliding on that id (a member with
 * write access on the same container, or a dishonest server), which must not be
 * adopted as if it were the pending local write.
 */
export function assertDocumentCreateSigner(
  input: { documentId: string; expectedSignerUserId: string },
  writerProjection: DocumentWriterProjectionResponse,
): void {
  const createEvent = readAccessEvent(
    readDocumentCreateBundle(input.documentId, writerProjection).event.event,
    `${LABEL} create event`,
  );
  assertDocumentCreateSignedBy(
    createEvent.signerUserId,
    input.expectedSignerUserId,
  );
}

/** Refuses a create that `expectedSignerUserId` did not sign. */
export function assertDocumentCreateSignedBy(
  signerUserId: string,
  expectedSignerUserId: string,
): void {
  if (signerUserId !== expectedSignerUserId) {
    throw new KeyingVerificationError(
      "signer_mismatch",
      `${LABEL} create event was signed by another user`,
    );
  }
}
