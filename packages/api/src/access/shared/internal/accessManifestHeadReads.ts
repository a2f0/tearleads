import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  accessManifestDocumentLinkProjection,
  accessManifestHeads,
  documents,
} from "@tearleads/api-shared/schema";
import {
  type AccessObjectKind,
  compareCanonicalStrings,
  type VerifiedDocumentLinkSetManifest,
} from "@tearleads/crypto";
import { and, eq, inArray } from "drizzle-orm";
import { uniqueSortedStrings as unique } from "../../../utils/array";
import { transactionHoldsLock } from "../../../utils/transactionLocks";
import {
  accessManifestHeadLockKey,
  type StoredAccessManifestHead,
  toStoredAccessManifestHead,
} from "./accessManifestHeadLocks";
import type { StoredAccessManifestDocumentLinkProjection } from "./accessManifestProjectionReads";
import { isCanonicalStoredUuid } from "./canonicalStoredUuid";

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

const storedDocumentHeadsByTransaction = new WeakMap<
  DatabaseSession,
  Map<string, DocumentHeadWithLinks>
>();

/**
 * Called by the manifest store once it has written a document link-set
 * manifest's links and head: keep what `getCurrentDocumentHeadWithLinks`
 * would now read, or drop what was kept for that document. It is kept only
 * when the head the store returned names the stored manifest and this
 * transaction holds that head exclusively (it inserted or advanced the row,
 * or locked it), so no other transaction can move it, and the manifest's
 * link rows are the ones the store just wrote from its link set. UUID
 * columns print canonically, so a link set spelled otherwise is not kept.
 * Nothing outside this module can put a head here, and one is never carried
 * from one transaction to another.
 */
export function noteStoredDocumentHeadWithLinks(
  executor: DatabaseSession,
  manifestHash: string,
  state: VerifiedDocumentLinkSetManifest["state"],
  head: StoredAccessManifestHead,
): void {
  const { documentId, linkedContainerIds } = state;
  let stored = storedDocumentHeadsByTransaction.get(executor);
  if (
    head.objectKind !== "document" ||
    head.objectId !== documentId ||
    head.manifestHash !== manifestHash ||
    !linkedContainerIds.every(isCanonicalStoredUuid) ||
    !transactionHoldsLock(
      executor,
      accessManifestHeadLockKey("document", documentId),
      "exclusive",
    )
  ) {
    stored?.delete(documentId);
    return;
  }
  if (!stored) {
    stored = new Map();
    storedDocumentHeadsByTransaction.set(executor, stored);
  }
  stored.set(documentId, {
    head,
    links: linkedContainerIds
      .map((containerId) => ({ manifestHash, documentId, containerId }))
      .sort((left, right) =>
        compareCanonicalStrings(left.containerId, right.containerId),
      ),
  });
}

/**
 * The head and links this transaction's own manifest store wrote for the
 * document, a copy per caller; `undefined` when it has to read them.
 */
export function storedDocumentHeadWithLinks(
  executor: DatabaseSession,
  documentId: string,
): DocumentHeadWithLinks | undefined {
  const stored = storedDocumentHeadsByTransaction
    .get(executor)
    ?.get(documentId);
  return stored && { head: stored.head, links: [...stored.links] };
}

/**
 * Call before a transaction writes or deletes document heads or link rows:
 * what it kept of them (of one document, or of all) is stale from then on.
 */
export function forgetStoredDocumentHeads(
  executor: DatabaseSession,
  documentId?: string,
): void {
  if (documentId === undefined) {
    storedDocumentHeadsByTransaction.delete(executor);
  } else {
    storedDocumentHeadsByTransaction.get(executor)?.delete(documentId);
  }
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
