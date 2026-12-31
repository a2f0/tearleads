import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import type { PrincipalHistoryVerificationKind } from "@tearleads/api-shared/schema";
import {
  createPrincipalHistoryIndexProof,
  createPrincipalPolicyHistoryVerifier,
  KeyingVerificationError,
  PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT,
  type PrincipalPolicyHistoryReferenceProof,
  type ReferencedPrincipalHead,
  type TransparencyInclusionProof,
  type VerifiedPrincipalPolicyHistory,
  verifyPrincipalPolicyHistoryReferences,
} from "@tearleads/crypto";
import { canonicalJsonEquals } from "../../../utils/canonicalJson";
import { PrincipalPolicyReferenceError } from "../shared";
import { readBufferedPrincipalHistoryNode } from "./principalHistoryCache";
import { readPrincipalHistoryProofNodes } from "./principalHistoryProofNodes";
import {
  type PrefetchedPrincipalHistoryEntries,
  principalHistoryError,
  principalHistoryHead,
  readPrincipalHistoryEntries,
} from "./principalHistoryRecords";

/** Validate the selection separately from the stable empty-selection prefix. */
export function requestedPrincipalHistoryReferences(
  head: ReferencedPrincipalHead,
  references: readonly ReferencedPrincipalHead[],
): readonly ReferencedPrincipalHead[] {
  try {
    if (references.length > PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT)
      throw new Error("too many requested principal references");
    const owned = references.map(principalHistoryHead);
    // Reuse the crypto input contract before reading any selected entries.
    createPrincipalPolicyHistoryVerifier({
      principalId: head.principalId,
      principalType: head.principalType,
      retainedReferences: owned,
    });
    if (owned.some((reference) => reference.version > head.version))
      throw new Error(
        "requested principal reference is newer than the pinned head",
      );
    return owned;
  } catch {
    throw new PrincipalPolicyReferenceError();
  }
}

export async function selectStoredPrincipalHistoryReferences(
  executor: DatabaseSession,
  history: VerifiedPrincipalPolicyHistory,
  requested: readonly ReferencedPrincipalHead[],
  kind: PrincipalHistoryVerificationKind,
  prefetchedEntries?: PrefetchedPrincipalHistoryEntries,
): Promise<VerifiedPrincipalPolicyHistory | null> {
  if (requested.length === 0) return history;
  const references: PrincipalPolicyHistoryReferenceProof[] = [];
  // One selection is bounded to 128 citations. Share repeated proof nodes
  // within it; the crypto verifier still treats every node as untrusted.
  const prefetched = await readPrincipalHistoryProofNodes(executor, [
    {
      rootHash: history.indexRootHash,
      treeSize: history.currentEntry.state.version,
      versions: requested.map((reference) => reference.version),
    },
  ]);
  const nodes = new Map<
    string,
    ReturnType<typeof readBufferedPrincipalHistoryNode>
  >([...prefetched].map(([hash, node]) => [hash, Promise.resolve(node)]));
  const readNode = (hash: string) => {
    const cached = nodes.get(hash);
    if (cached) return cached;
    const pending = readBufferedPrincipalHistoryNode(executor, hash);
    nodes.set(hash, pending);
    return pending;
  };
  // Preparation just read and authenticated the current entry (including
  // when resuming a saved prefix). Reuse that exact result for a head citation;
  // older citations still require their stored artifacts and inclusion proof,
  // read here as one set (the selection is bounded to 128 citations).
  const headVersion = history.currentEntry.state.version;
  const stored = await readPrincipalHistoryEntries(
    executor,
    history.currentEntry.state,
    requested
      .map((reference) => reference.version)
      .filter((version) => version !== headVersion),
    prefetchedEntries,
  );
  for (const reference of requested) {
    const entry =
      reference.version === headVersion
        ? history.currentEntry
        : stored.get(reference.version);
    // Raised at the citation's position, so error order is unchanged.
    if (!entry)
      throw principalHistoryError(kind, "principal history entry is missing");
    let proof: TransparencyInclusionProof;
    try {
      proof = await createPrincipalHistoryIndexProof({
        rootHash: history.indexRootHash,
        treeSize: history.currentEntry.state.version,
        version: reference.version,
        readNode,
      });
    } catch (error) {
      // Scope, position and the root came from the locally finished prefix.
      // Only untrusted node material is read by this proof-construction step.
      if (error instanceof KeyingVerificationError) return null;
      throw error;
    }
    // First authenticate the stored entry independently of the requested
    // citation, so storage corruption keeps its integrity classification.
    references.push({
      reference: principalHistoryHead(entry.state),
      entry,
      proof,
    });
  }
  const selected = await verifyPrincipalPolicyHistoryReferences({
    history,
    references,
  });
  if (!selected.ok) throw principalHistoryError(kind, selected.error.message);
  if (
    references.some(
      (item, index) => !canonicalJsonEquals(item.reference, requested[index]),
    )
  )
    throw new PrincipalPolicyReferenceError();
  return selected.value;
}
