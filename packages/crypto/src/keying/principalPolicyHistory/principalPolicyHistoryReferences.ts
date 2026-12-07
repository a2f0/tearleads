import { runVerifier, throwVerification } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import { normalizePrincipalPolicyStateChainEntry } from "../principalPolicy/principalPolicyChainEntry";
import { principalPolicyStateMatchesReference } from "../principalPolicy/principalPolicyReference";
import type {
  NormalizedPrincipalPolicyStateChainEntry,
  PrincipalPolicyStateChainEntry,
} from "../principalPolicy/principalPolicyTypes";
import {
  assertTransparencyInclusion,
  normalizeTransparencyInclusionProof,
} from "../transparency/transparencyProofs";
import { normalizePrincipalHistoryInput } from "./principalPolicyHistoryChecks";
import { principalHistoryIndexLeaf } from "./principalPolicyHistoryIndex";
import {
  type HistorySelection,
  selectHistoryEntriesInCore,
} from "./principalPolicyHistoryReferenceCrossing";
import {
  makeVerifiedPrincipalPolicyHistory,
  ownVerifiedPrincipalPolicyHistory,
  PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT,
  type PrincipalPolicyHistoryReferenceProof,
  type VerifiedPrincipalPolicyHistory,
} from "./principalPolicyHistoryTypes";

export type { PrincipalPolicyHistoryReferenceProof } from "./principalPolicyHistoryTypes";

function assertProofBudget(
  references: readonly PrincipalPolicyHistoryReferenceProof[],
): void {
  if (
    !Array.isArray(references) ||
    references.length > PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT
  )
    throwVerification("invalid_shape", "too many principal history proofs");
  const count = references.length;
  for (let index = 0; index < count; index += 1) {
    const path = references[index]?.proof.auditPath;
    if (!Array.isArray(path) || path.length > 53)
      throwVerification(
        "invalid_shape",
        "principal history proof exceeds its budget",
      );
  }
}

/**
 * A selection the core cannot be handed, verified by the TypeScript the core
 * replaced for every other: an entry too long for one keying request, or one
 * whose signature is not text a signature could be. Each entry is still
 * normalized, hashed, and proven by the core, a call each.
 */
async function selectOversizedHistoryEntries(
  { indexRootHash, treeSize }: HistorySelection,
  selected: readonly PrincipalPolicyHistoryReferenceProof[],
): Promise<NormalizedPrincipalPolicyStateChainEntry[]> {
  const entries: NormalizedPrincipalPolicyStateChainEntry[] = [];
  for (const item of selected) {
    const entry = await normalizePrincipalPolicyStateChainEntry(item.entry);
    const proof = normalizeTransparencyInclusionProof(item.proof);
    if (
      !principalPolicyStateMatchesReference(entry.state, item.reference) ||
      entry.state.version > treeSize ||
      proof.leafIndex !== entry.state.version - 1
    )
      throwVerification(
        "object_mismatch",
        "principal history proof reference mismatch",
      );
    await assertTransparencyInclusion({
      leafHash: await principalHistoryIndexLeaf(entry.state),
      checkpoint: {
        logId: "principal-history",
        rootHash: indexRootHash,
        treeSize,
      },
      proof,
    });
    entries.push(entry);
  }
  return entries;
}

/**
 * Select new retained references without replaying signatures. Inclusion is
 * checked against the private root owned by a local verifier, never a peer's
 * claimed root. Each leaf commits to the exact signed entry already accepted.
 * Replaces the retained selection; the current entry is always included.
 * A separate checkpoint proof preserves the full 128-citation selection budget.
 */
export function verifyPrincipalPolicyHistoryReferences(input: {
  readonly history: VerifiedPrincipalPolicyHistory;
  readonly references: readonly PrincipalPolicyHistoryReferenceProof[];
  readonly checkpointReference?:
    | PrincipalPolicyHistoryReferenceProof
    | undefined;
}): Promise<KeyingVerificationResult<VerifiedPrincipalPolicyHistory>> {
  return runVerifier(async () => {
    const history = ownVerifiedPrincipalPolicyHistory(input.history);
    const supplied = input.references;
    const suppliedCheckpoint = input.checkpointReference;
    assertProofBudget(supplied);
    if (suppliedCheckpoint !== undefined)
      assertProofBudget([suppliedCheckpoint]);
    const references = structuredClone(supplied);
    const checkpoint = structuredClone(suppliedCheckpoint);
    assertProofBudget(references);
    const scope = {
      principalId: history.currentEntry.state.principalId,
      principalType: history.currentEntry.state.principalType,
    };
    normalizePrincipalHistoryInput({
      ...scope,
      retainedReferences: references.map((item) => item.reference),
    });
    const selected = [...references];
    if (checkpoint !== undefined) {
      assertProofBudget([checkpoint]);
      normalizePrincipalHistoryInput({
        ...scope,
        retainedReferences: [checkpoint.reference],
      });
      selected.push(checkpoint);
    }
    const entries = new Map<number, PrincipalPolicyStateChainEntry>();
    const treeSize = history.currentEntry.state.version;
    const selection = { indexRootHash: history.indexRootHash, treeSize };
    const accepted =
      selectHistoryEntriesInCore(selection, selected) ??
      (await selectOversizedHistoryEntries(selection, selected));
    for (const entry of accepted) entries.set(entry.state.version, entry);
    entries.set(treeSize, history.currentEntry);
    return makeVerifiedPrincipalPolicyHistory(
      {
        ...history,
        retainedEntries: [...entries.values()].sort(
          (left, right) => left.state.version - right.state.version,
        ),
      },
      history.latestAuthority,
    );
  });
}
