import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  accessManifestHeads,
  documentContentKeyEpochs,
} from "@tearleads/api-shared/schema";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { uniqueSortedStrings as unique } from "../../../utils/array";
import {
  listDocumentContentKeyTargetsByEpochIds,
  toStoredBundle,
} from "./documentContentKeyBundleReads";
import type { StoredDocumentContentKeyBundle } from "./documentContentKeyTargets";

/**
 * The latest content-key bundle of each document that has a current head, as
 * the single latest-bundle read returns one: the whole epoch row, its sealed
 * keyring included, with every target of that epoch. One epoch statement and
 * one target statement serve all the documents. The epoch statement probes
 * the `(document_id, content_key_epoch)` index once per document, as the
 * single read does, however many epochs a document has. A document without a
 * head or without an epoch has no entry.
 */
export async function getLatestDocumentContentKeyBundles(
  documentIds: readonly string[],
  executor: DatabaseSession,
): Promise<Map<string, StoredDocumentContentKeyBundle>> {
  const bundles = new Map<string, StoredDocumentContentKeyBundle>();
  const uniqueIds = unique(documentIds);
  if (uniqueIds.length === 0) return bundles;
  const latest = executor
    .select()
    .from(documentContentKeyEpochs)
    .where(
      eq(documentContentKeyEpochs.documentId, accessManifestHeads.objectId),
    )
    .orderBy(desc(documentContentKeyEpochs.contentKeyEpoch))
    .limit(1)
    .as("latest_epoch");
  const rows = await executor
    .select({
      bundleHash: latest.bundleHash,
      contentKeyCommitment: latest.contentKeyCommitment,
      contentKeyEpoch: latest.contentKeyEpoch,
      documentId: latest.documentId,
      id: latest.id,
      linkSetManifestHash: latest.linkSetManifestHash,
      predecessorBridge: latest.predecessorBridge,
      sealedKeyring: latest.sealedKeyring,
      signedBundle: latest.signedBundle,
      targetHash: latest.targetHash,
    })
    .from(accessManifestHeads)
    .innerJoinLateral(latest, sql`true`)
    .where(
      and(
        eq(accessManifestHeads.objectKind, "document"),
        inArray(accessManifestHeads.objectId, uniqueIds),
      ),
    );
  const targetsByEpochId = await listDocumentContentKeyTargetsByEpochIds(
    rows.map((row) => row.id),
    executor,
  );
  for (const row of rows) {
    bundles.set(
      row.documentId,
      await toStoredBundle(row, executor, targetsByEpochId.get(row.id) ?? []),
    );
  }
  return bundles;
}
