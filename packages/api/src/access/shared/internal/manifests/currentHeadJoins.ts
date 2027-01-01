import {
  accessManifestContainerGrantProjection,
  accessManifestDocumentLinkProjection,
  accessManifestHeads,
} from "@tearleads/api-shared/schema";
import { and, eq, type SQL } from "drizzle-orm";

/** Joins the container grant projection to the container's CURRENT manifest head. */
export function atCurrentContainerHead(): SQL | undefined {
  return and(
    eq(accessManifestHeads.objectKind, "container"),
    eq(
      accessManifestHeads.objectId,
      accessManifestContainerGrantProjection.containerId,
    ),
    eq(
      accessManifestHeads.manifestHash,
      accessManifestContainerGrantProjection.manifestHash,
    ),
  );
}

/**
 * Joins the document link projection to the document's CURRENT manifest head.
 * These are the document's current links: the same signed
 * `linkedContainerIds` authorization reads, with no separately materialized
 * copy to keep in step.
 */
export function atCurrentDocumentHead(): SQL | undefined {
  return and(
    eq(accessManifestHeads.objectKind, "document"),
    eq(
      accessManifestHeads.objectId,
      accessManifestDocumentLinkProjection.documentId,
    ),
    eq(
      accessManifestHeads.manifestHash,
      accessManifestDocumentLinkProjection.manifestHash,
    ),
  );
}
