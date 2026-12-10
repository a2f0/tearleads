import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import {
  getAccessManifestBundles,
  getCurrentDocumentHeadsWithObservations,
} from "../../access/read/accessManifestStore";
import { listDocumentContentWriteDependencyHashesByDocumentId } from "../../access/read/contentWriteDependencies";
import { getLatestDocumentContentKeyBundles } from "../../access/read/documentContentKeyStore";
import {
  type DocumentHeadWithLinks,
  resolveCurrentDocumentKekTargetsBatch,
} from "../../access/read/documentKekTargets";
import type { ContainerWriterProjectionContext } from "../containers/writerProjection";

/*
 * Set reads for the batch projection routes. Each replaces one statement per
 * document with one statement for all of them and stores what it found in
 * `context.documentReads`. The walk of each document is unchanged: it takes a
 * held row where one exists and otherwise issues the single read it always
 * has, so a document the set read did not find, or could not convert, is
 * refused by the same code, with the same error, as before. No read here
 * takes a lock, and a request names at most
 * `MAX_WRITER_PROJECTION_BATCH_ITEMS` documents, which bounds every list.
 */

/**
 * Every document's current head, with its links and the requester's
 * observation of it, in one statement, and those heads' manifest bundles in
 * a second, kept in the transaction's bundle memo. An unreadable bundle is not kept: the walk that
 * reaches it reads it, and fails, as it always has. Returns the documents
 * that have a head.
 */
export async function prefetchDocumentProjectionHeads(
  context: ContainerWriterProjectionContext,
  tx: DatabaseTransaction,
  documentIds: readonly string[],
  userId: string,
): Promise<string[]> {
  const heads = await getCurrentDocumentHeadsWithObservations(
    documentIds,
    userId,
    tx,
  );
  for (const [documentId, read] of heads) {
    context.documentReads.headByDocumentId.set(documentId, read);
  }
  await getAccessManifestBundles(
    Array.from(heads.values(), (read) => read.head.manifestHash),
    tx,
    true,
  );
  return [...heads.keys()];
}

/**
 * Current KEK targets of every document, from the head and links
 * `prefetchDocumentProjectionHeads` holds for it (one head read per document
 * in all) and one container resolution over the union of their linked
 * containers. When that union fails, each document is resolved alone, so a
 * damaged container refuses only the documents linked to it; each result is
 * the one the single resolution reaches, kept for the point where the
 * document's walk asks for it.
 */
export async function prefetchDocumentKekTargets(
  context: ContainerWriterProjectionContext,
  tx: DatabaseTransaction,
  documentIds: readonly string[],
): Promise<void> {
  const heldHeads = new Map<string, DocumentHeadWithLinks>();
  for (const documentId of documentIds) {
    const held = context.documentReads.headByDocumentId.get(documentId);
    if (held?.links) {
      heldHeads.set(documentId, { head: held.head, links: [...held.links] });
    }
  }
  const results = await resolveCurrentDocumentKekTargetsBatch(
    documentIds,
    tx,
    true,
    heldHeads,
  );
  for (const [documentId, result] of results) {
    context.documentReads.kekTargetsByDocumentId.set(documentId, result);
  }
}

/**
 * The latest content-key bundle and the content-write dependency hashes of
 * every document: three statements for all of them. Call it only for
 * documents the requester is already authorized to read, as the single reads
 * run only after authorization.
 */
export async function prefetchDocumentContentKeys(
  context: ContainerWriterProjectionContext,
  tx: DatabaseTransaction,
  documentIds: readonly string[],
): Promise<void> {
  const { documentReads } = context;
  const bundles = await getLatestDocumentContentKeyBundles(documentIds, tx);
  for (const [documentId, bundle] of bundles) {
    documentReads.latestContentKeyBundleByDocumentId.set(documentId, bundle);
  }
  const dependencies =
    await listDocumentContentWriteDependencyHashesByDocumentId(
      documentIds,
      tx,
      { includeContentKeyBundles: true },
    );
  for (const [documentId, hashes] of dependencies) {
    documentReads.writeDependencyHashesByDocumentId.set(documentId, hashes);
  }
}
