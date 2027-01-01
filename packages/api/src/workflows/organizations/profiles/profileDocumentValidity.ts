import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  accessManifestDocumentLinkProjection,
  accessManifestHeads,
  containerMetadataDocuments,
  containers,
} from "@tearleads/api-shared/schema";
import { deriveOrganizationMetadataContainerSystemSlot } from "@tearleads/crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { uniqueSortedStrings } from "../../../utils/array";

interface ProfileDocumentLinkRow {
  readonly containerOrganizationId: string;
  readonly documentId: string;
  readonly systemSlot: string | null;
}

function collectLinksByDocumentId(
  rows: readonly ProfileDocumentLinkRow[],
): ReadonlyMap<string, ProfileDocumentLinkRow[]> {
  const linksByDocumentId = new Map<string, ProfileDocumentLinkRow[]>();
  for (const row of rows) {
    const links = linksByDocumentId.get(row.documentId) ?? [];
    links.push(row);
    linksByDocumentId.set(row.documentId, links);
  }
  return linksByDocumentId;
}

/**
 * Filters candidate profile document IDs through the authoritative current link
 * set, requiring each document to be a non-metadata document linked exclusively
 * to `input.organizationId`'s container holding `input.systemSlot`.
 */
export async function listValidSystemSlotProfileDocumentIds(input: {
  readonly executor: DatabaseSession;
  readonly organizationId: string;
  readonly profileDocumentIds: readonly string[];
  readonly systemSlot: string;
}): Promise<ReadonlySet<string>> {
  const profileDocumentIds = uniqueSortedStrings(input.profileDocumentIds);
  if (profileDocumentIds.length === 0) {
    return new Set();
  }
  const rows = await input.executor
    .select({
      containerOrganizationId: containers.organizationId,
      documentId: accessManifestHeads.objectId,
      systemSlot: containers.systemSlot,
    })
    .from(accessManifestHeads)
    .innerJoin(
      accessManifestDocumentLinkProjection,
      and(
        eq(
          accessManifestDocumentLinkProjection.documentId,
          accessManifestHeads.objectId,
        ),
        eq(
          accessManifestDocumentLinkProjection.manifestHash,
          accessManifestHeads.manifestHash,
        ),
      ),
    )
    .innerJoin(
      containers,
      eq(containers.id, accessManifestDocumentLinkProjection.containerId),
    )
    .leftJoin(
      containerMetadataDocuments,
      eq(containerMetadataDocuments.documentId, accessManifestHeads.objectId),
    )
    .where(
      and(
        eq(accessManifestHeads.objectKind, "document"),
        eq(accessManifestHeads.organizationId, input.organizationId),
        inArray(accessManifestHeads.objectId, profileDocumentIds),
        isNull(containerMetadataDocuments.documentId),
      ),
    );
  const linksByDocumentId = collectLinksByDocumentId(rows);
  return new Set(
    profileDocumentIds.filter((documentId) => {
      const links = linksByDocumentId.get(documentId);
      const link = links?.[0];
      return (
        links?.length === 1 &&
        link?.containerOrganizationId === input.organizationId &&
        link.systemSlot === input.systemSlot
      );
    }),
  );
}

/**
 * The organization profile pointer is an unsigned selector, so it may name only
 * a document whose current head links it to exactly the organization metadata
 * system container, where provisioning and the org-manager editor create it.
 * Only admins write there; any other organization document would let its
 * writers spoof the organization's display name. The container's own metadata
 * document is refused too.
 */
export async function isOrganizationProfileDocument(input: {
  readonly executor: DatabaseSession;
  readonly organizationId: string;
  readonly profileDocumentId: string;
}): Promise<boolean> {
  const validIds = await listValidSystemSlotProfileDocumentIds({
    executor: input.executor,
    organizationId: input.organizationId,
    profileDocumentIds: [input.profileDocumentId],
    systemSlot: await deriveOrganizationMetadataContainerSystemSlot({
      organizationId: input.organizationId,
    }),
  });
  return validIds.has(input.profileDocumentId);
}
