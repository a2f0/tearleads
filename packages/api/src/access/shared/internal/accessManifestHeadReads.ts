import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  accessManifestDocumentLinkProjection,
  accessManifestHeads,
  documents,
} from "@tearleads/api-shared/schema";
import {
  type AccessObjectKind,
  compareCanonicalStrings,
} from "@tearleads/crypto";
import { and, eq, inArray } from "drizzle-orm";
import { uniqueSortedStrings as unique } from "../../../utils/array";
import {
  type StoredAccessManifestHead,
  toStoredAccessManifestHead,
} from "./accessManifestHeadLocks";
import type { StoredAccessManifestDocumentLinkProjection } from "./accessManifestProjectionReads";

/** A document's current head and its link projection rows. */
export interface DocumentHeadWithLinks {
  readonly head: StoredAccessManifestHead;
  readonly links: StoredAccessManifestDocumentLinkProjection[];
}

export async function loadCurrentAccessManifestHead(
  objectKind: AccessObjectKind,
  objectId: string,
  executor: DatabaseSession,
): Promise<StoredAccessManifestHead | null> {
  const [head] = await executor
    .select()
    .from(accessManifestHeads)
    .where(
      and(
        eq(accessManifestHeads.objectKind, objectKind),
        eq(accessManifestHeads.objectId, objectId),
      ),
    )
    .limit(1);

  return head ? toStoredAccessManifestHead(head) : null;
}

export async function getCurrentAccessManifestHead(
  objectKind: AccessObjectKind,
  objectId: string,
  executor: DatabaseSession,
): Promise<StoredAccessManifestHead | null> {
  return loadCurrentAccessManifestHead(objectKind, objectId, executor);
}

export async function getCurrentAccessManifestHeads(
  objectKind: AccessObjectKind,
  objectIds: readonly string[],
  executor: DatabaseSession,
): Promise<Map<string, StoredAccessManifestHead>> {
  const uniqueObjectIds = unique(objectIds);
  if (uniqueObjectIds.length === 0) {
    return new Map();
  }

  const heads = await executor
    .select()
    .from(accessManifestHeads)
    .where(
      and(
        eq(accessManifestHeads.objectKind, objectKind),
        inArray(accessManifestHeads.objectId, uniqueObjectIds),
      ),
    );

  return new Map(
    heads.map((head) => [head.objectId, toStoredAccessManifestHead(head)]),
  );
}

/** A document's current head and its link projection rows, in one read. */
export async function getCurrentDocumentHeadWithLinks(
  documentId: string,
  executor: DatabaseSession,
): Promise<DocumentHeadWithLinks | null> {
  const rows = await executor
    .select({
      head: accessManifestHeads,
      link: {
        manifestHash: accessManifestDocumentLinkProjection.manifestHash,
        documentId: accessManifestDocumentLinkProjection.documentId,
        containerId: accessManifestDocumentLinkProjection.containerId,
      },
    })
    .from(accessManifestHeads)
    .leftJoin(
      accessManifestDocumentLinkProjection,
      eq(
        accessManifestDocumentLinkProjection.manifestHash,
        accessManifestHeads.manifestHash,
      ),
    )
    .where(
      and(
        eq(accessManifestHeads.objectKind, "document"),
        eq(accessManifestHeads.objectId, documentId),
      ),
    );
  const [first] = rows;
  if (!first) return null;
  return {
    head: toStoredAccessManifestHead(first.head),
    // Sort the tiny per-document link set in JS to avoid a Postgres Sort node (#3396).
    links: rows
      .flatMap(({ link }) => (link ? [link] : []))
      .sort((left, right) =>
        compareCanonicalStrings(left.containerId, right.containerId),
      ),
  };
}

/** Keep authoritative existence distinct from a missing/corrupt head. */
export async function getDocumentWithCurrentHeadAndLinks(
  documentId: string,
  executor: DatabaseSession,
) {
  const rows = await executor
    .select({
      documentId: documents.id,
      head: accessManifestHeads,
      link: {
        manifestHash: accessManifestDocumentLinkProjection.manifestHash,
        documentId: accessManifestDocumentLinkProjection.documentId,
        containerId: accessManifestDocumentLinkProjection.containerId,
      },
    })
    .from(documents)
    .leftJoin(
      accessManifestHeads,
      and(
        eq(accessManifestHeads.objectKind, "document"),
        eq(accessManifestHeads.objectId, documents.id),
      ),
    )
    .leftJoin(
      accessManifestDocumentLinkProjection,
      eq(
        accessManifestDocumentLinkProjection.manifestHash,
        accessManifestHeads.manifestHash,
      ),
    )
    .where(eq(documents.id, documentId));
  const first = rows[0];
  return {
    exists: first !== undefined,
    current: first?.head
      ? {
          head: toStoredAccessManifestHead(first.head),
          links: rows
            .flatMap(({ link }) => (link ? [link] : []))
            .sort((left, right) =>
              compareCanonicalStrings(left.containerId, right.containerId),
            ),
        }
      : null,
  };
}
