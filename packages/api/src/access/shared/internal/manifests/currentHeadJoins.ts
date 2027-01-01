import {
  accessManifestContainerGrantProjection,
  accessManifestDocumentLinkProjection,
  accessManifestHeads,
} from "@tearleads/api-shared/schema";
import { and, eq, type SQL } from "drizzle-orm";

/**
 * Joins a container projection (its grants, or the principal heads it cites)
 * to the container's CURRENT manifest head.
 */
export function atCurrentContainerHead(
  projection: Pick<
    typeof accessManifestContainerGrantProjection,
    "containerId" | "manifestHash"
  > = accessManifestContainerGrantProjection,
): SQL | undefined {
  return and(
    eq(accessManifestHeads.objectKind, "container"),
    eq(accessManifestHeads.objectId, projection.containerId),
    eq(accessManifestHeads.manifestHash, projection.manifestHash),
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
