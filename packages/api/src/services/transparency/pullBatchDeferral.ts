import type { DocumentPullBatchResultItem } from "@tearleads/validators/response";
import { MAX_ENVELOPE_REQUIRED_LEAVES } from "../../workflows/transparency/proofEnvelope";
import type { DocumentContentHeadLeaf } from "./contentHeadLeaves";
import { dekRefKey } from "./objectLeafLoaders";

function collectItemUnseenLeafKeys(
  item: Extract<DocumentPullBatchResultItem, { readonly sync: unknown }>,
  contentHeadsByUpdateId: ReadonlyMap<string, DocumentContentHeadLeaf>,
  seenDekKeys: ReadonlySet<string>,
  seenHeadHashes: ReadonlySet<string>,
): {
  readonly newDekKeys: ReadonlySet<string>;
  readonly newHeadHashes: ReadonlySet<string>;
} {
  const newDekKeys = new Set<string>();
  for (const bundle of item.sync.contentKeyBundles) {
    const key = dekRefKey({
      contentKeyEpoch: bundle.contentKeyEpoch,
      documentId: item.documentId,
    });
    if (!seenDekKeys.has(key)) newDekKeys.add(key);
  }
  const newHeadHashes = new Set<string>();
  for (const update of item.sync.updates) {
    const leaf = contentHeadsByUpdateId.get(update.id);
    if (leaf && !seenHeadHashes.has(leaf.writeHeaderHash)) {
      newHeadHashes.add(leaf.writeHeaderHash);
    }
  }
  return { newDekKeys, newHeadHashes };
}

/**
 * Marks subsequent pull-batch items as `{ deferred: true }` once including
 * them would push the batch past `MAX_ENVELOPE_REQUIRED_LEAVES` (1,024),
 * ensuring every kept document's `contentHead` leaves are proven inline and
 * quarantined heads cannot bypass per-item `409` isolation.
 */
export function deferItemsExceedingEnvelopeLeafBudget(
  results: readonly DocumentPullBatchResultItem[],
  contentHeadsByUpdateId: ReadonlyMap<string, DocumentContentHeadLeaf>,
): DocumentPullBatchResultItem[] {
  let usedLeaves = 0;
  let keptSyncItems = 0;
  const seenDekKeys = new Set<string>();
  const seenHeadHashes = new Set<string>();
  return results.map((item) => {
    if (!("sync" in item)) return item;
    const { newDekKeys, newHeadHashes } = collectItemUnseenLeafKeys(
      item,
      contentHeadsByUpdateId,
      seenDekKeys,
      seenHeadHashes,
    );
    const addedLeaves = newDekKeys.size + newHeadHashes.size;
    if (
      keptSyncItems > 0 &&
      usedLeaves + addedLeaves > MAX_ENVELOPE_REQUIRED_LEAVES
    ) {
      return { deferred: true, documentId: item.documentId };
    }
    keptSyncItems += 1;
    usedLeaves += addedLeaves;
    for (const key of newDekKeys) seenDekKeys.add(key);
    for (const hash of newHeadHashes) seenHeadHashes.add(hash);
    return item;
  });
}
