import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  accessManifestDocumentLinkProjection,
  accessManifestHeads,
  documentManifestObservations,
  documents,
} from "@tearleads/api-shared/schema";
import {
  type AccessObjectKind,
  compareCanonicalStrings,
} from "@tearleads/crypto";
import { and, eq, inArray, type SQL } from "drizzle-orm";
import { uniqueSortedStrings as unique } from "../../../../utils/array";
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

const documentLinkProjectionColumns = (() => {
  const { manifestHash, documentId, containerId } =
    accessManifestDocumentLinkProjection;
  return { manifestHash, documentId, containerId };
})();

function sortDocumentLinks(
  links: readonly StoredAccessManifestDocumentLinkProjection[],
): StoredAccessManifestDocumentLinkProjection[] {
  return [...links].sort((left, right) =>
    compareCanonicalStrings(left.containerId, right.containerId),
  );
}

function selectDocumentHeadWithLinkRows(
  executor: DatabaseSession,
  whereClause: SQL | undefined,
) {
  return executor
    .select({
      head: accessManifestHeads,
      link: documentLinkProjectionColumns,
    })
    .from(accessManifestHeads)
    .leftJoin(
      accessManifestDocumentLinkProjection,
      eq(
        accessManifestDocumentLinkProjection.manifestHash,
        accessManifestHeads.manifestHash,
      ),
    )
    .where(whereClause);
}

function selectDocumentExistenceWithHeadAndLinkRows(
  executor: DatabaseSession,
  whereClause: SQL | undefined,
) {
  return executor
    .select({
      documentId: documents.id,
      head: accessManifestHeads,
      link: documentLinkProjectionColumns,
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
    .where(whereClause);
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

/**
 * Current heads of several documents with their link projection rows, as
 * `getCurrentDocumentHeadsWithLinks` reads them, and whether `userId` holds
 * an observation of each exact head. `(user, document, hash)` is unique
 * among observations, so that join adds a column and no row: one statement
 * serves the reader of the head, the reader of its links, and the observation
 * check.
 */
export async function getCurrentDocumentHeadsWithObservations(
  documentIds: readonly string[],
  userId: string,
  executor: DatabaseSession,
): Promise<
  Map<string, DocumentHeadWithLinks & { readonly observed: boolean }>
> {
  const uniqueIds = unique(documentIds);
  if (uniqueIds.length === 0) return new Map();
  const rows = await executor
    .select({
      head: accessManifestHeads,
      link: documentLinkProjectionColumns,
      observationId: documentManifestObservations.id,
    })
    .from(accessManifestHeads)
    .leftJoin(
      accessManifestDocumentLinkProjection,
      eq(
        accessManifestDocumentLinkProjection.manifestHash,
        accessManifestHeads.manifestHash,
      ),
    )
    .leftJoin(
      documentManifestObservations,
      and(
        eq(documentManifestObservations.userId, userId),
        eq(
          documentManifestObservations.documentId,
          accessManifestHeads.objectId,
        ),
        eq(
          documentManifestObservations.manifestHash,
          accessManifestHeads.manifestHash,
        ),
      ),
    )
    .where(
      and(
        eq(accessManifestHeads.objectKind, "document"),
        inArray(accessManifestHeads.objectId, uniqueIds),
      ),
    );
  const observedIds = new Set(
    rows.flatMap((row) =>
      row.observationId === null ? [] : [row.head.objectId],
    ),
  );
  return new Map(
    Array.from(groupDocumentHeadRows(rows), ([documentId, current]) => [
      documentId,
      { ...current, observed: observedIds.has(documentId) },
    ]),
  );
}

/** A document's current head and its link projection rows, in one read. */
export async function getCurrentDocumentHeadWithLinks(
  documentId: string,
  executor: DatabaseSession,
): Promise<DocumentHeadWithLinks | null> {
  const rows = await selectDocumentHeadWithLinkRows(
    executor,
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
    links: sortDocumentLinks(rows.flatMap(({ link }) => (link ? [link] : []))),
  };
}

/** Keep authoritative existence distinct from a missing/corrupt head. */
export async function getDocumentWithCurrentHeadAndLinks(
  documentId: string,
  executor: DatabaseSession,
) {
  const rows = await selectDocumentExistenceWithHeadAndLinkRows(
    executor,
    eq(documents.id, documentId),
  );
  const first = rows[0];
  return {
    exists: first !== undefined,
    current: first?.head
      ? {
          head: toStoredAccessManifestHead(first.head),
          links: sortDocumentLinks(
            rows.flatMap(({ link }) => (link ? [link] : [])),
          ),
        }
      : null,
  };
}

function groupDocumentHeadRows(
  rows: ReadonlyArray<{
    readonly head: typeof accessManifestHeads.$inferSelect;
    readonly link: StoredAccessManifestDocumentLinkProjection | null;
  }>,
): Map<string, DocumentHeadWithLinks> {
  const byDocId = new Map<
    string,
    {
      head: StoredAccessManifestHead;
      links: StoredAccessManifestDocumentLinkProjection[];
    }
  >();
  for (const row of rows) {
    let entry = byDocId.get(row.head.objectId);
    if (!entry) {
      entry = { head: toStoredAccessManifestHead(row.head), links: [] };
      byDocId.set(row.head.objectId, entry);
    }
    if (row.link) entry.links.push(row.link);
  }
  for (const entry of byDocId.values()) {
    entry.links = sortDocumentLinks(entry.links);
  }
  return byDocId;
}

/** Current heads and link projections for multiple documents in one read. */
export async function getCurrentDocumentHeadsWithLinks(
  documentIds: readonly string[],
  executor: DatabaseSession,
): Promise<Map<string, DocumentHeadWithLinks>> {
  const uniqueIds = unique(documentIds);
  if (uniqueIds.length === 0) return new Map();
  const rows = await selectDocumentHeadWithLinkRows(
    executor,
    and(
      eq(accessManifestHeads.objectKind, "document"),
      inArray(accessManifestHeads.objectId, uniqueIds),
    ),
  );
  return groupDocumentHeadRows(rows);
}

/** Authoritative existence + current head and links for multiple documents in one read. */
export async function getDocumentsWithCurrentHeadsAndLinks(
  documentIds: readonly string[],
  executor: DatabaseSession,
): Promise<
  Map<
    string,
    { readonly exists: boolean; readonly current: DocumentHeadWithLinks | null }
  >
> {
  const uniqueIds = unique(documentIds);
  if (uniqueIds.length === 0) return new Map();
  const rows = await selectDocumentExistenceWithHeadAndLinkRows(
    executor,
    inArray(documents.id, uniqueIds),
  );
  const existingIds = new Set(rows.map((row) => row.documentId));
  const headsByDocId = groupDocumentHeadRows(
    rows.flatMap((row) =>
      row.head ? [{ head: row.head, link: row.link }] : [],
    ),
  );
  return new Map(
    uniqueIds.map((documentId) => [
      documentId,
      {
        exists: existingIds.has(documentId),
        current: headsByDocId.get(documentId) ?? null,
      },
    ]),
  );
}
