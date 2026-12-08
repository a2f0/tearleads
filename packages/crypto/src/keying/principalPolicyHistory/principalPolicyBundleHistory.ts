import { runVerifier, throwVerification } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import { normalizePrincipalPolicyStateChainEntry } from "../principalPolicy/principalPolicyChainEntry";
import type {
  NormalizedPrincipalPolicyStateChainEntry,
  PrincipalPolicyBundle,
  PrincipalPolicySignedState,
  PrincipalPolicyStateChainEntry,
  VerifiedPrincipalPolicy,
} from "../principalPolicy/principalPolicyTypes";
import { makeVerifiedPrincipalPolicy } from "../principalPolicy/principalPolicyTypes";
import { verifyPrincipalPolicyCurrent } from "../principalPolicyCurrent/principalPolicyCurrent";
import { verifyBundleHistoryInCore } from "./principalPolicyBundleHistoryCrossing";
import {
  appendPrincipalHistoryIndex,
  type PrincipalHistoryIndexFrontier,
} from "./principalPolicyHistoryIndex";
import {
  ownVerifiedPrincipalPolicyHistory,
  PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT,
  type VerifiedPrincipalPolicyHistory,
} from "./principalPolicyHistoryTypes";

function assertBundleEntryInScope(
  state: PrincipalPolicySignedState,
  index: number,
  current: Pick<VerifiedPrincipalPolicy, "principalId" | "principalType">,
): void {
  if (
    state.version !== index + 1 ||
    state.principalType !== current.principalType ||
    state.principalId !== current.principalId
  )
    throwVerification(
      "object_mismatch",
      "principal bundle history scope or order differs",
    );
}

/** A full page, or the final entry, appends the pending batch to the index. */
function closesIndexPage(
  batchLength: number,
  index: number,
  version: number,
): boolean {
  return (
    batchLength === PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT || index === version - 1
  );
}

/**
 * A bundle with an entry that cannot cross into `@tearleads/core`, held to
 * the history by the TypeScript the core replaced for every other: each
 * entry is still normalized and hashed by the core, a call each, and its
 * place and the index root are compared here.
 */
async function verifyOversizedBundleHistory(
  current: Pick<VerifiedPrincipalPolicy, "principalId" | "principalType">,
  indexRootHash: string,
  given: readonly PrincipalPolicyStateChainEntry[],
): Promise<NormalizedPrincipalPolicyStateChainEntry[]> {
  const entries: NormalizedPrincipalPolicyStateChainEntry[] = [];
  let frontier: PrincipalHistoryIndexFrontier = [];
  let rootHash: string | null = null;
  let batch: PrincipalPolicySignedState[] = [];
  for (const [index, one] of given.entries()) {
    const entry = await normalizePrincipalPolicyStateChainEntry(one);
    assertBundleEntryInScope(entry.state, index, current);
    entries.push(entry);
    batch.push(entry.state);
    if (closesIndexPage(batch.length, index, given.length)) {
      const appended = await appendPrincipalHistoryIndex(frontier, batch);
      frontier = appended.frontier;
      rootHash = appended.rootHash;
      batch = [];
    }
  }
  if (rootHash !== indexRootHash)
    throwVerification(
      "hash_mismatch",
      "principal bundle history differs from verified history",
    );
  return entries;
}

/** Check a complete bundle against locally verified history without replaying signatures. */
export function verifyPrincipalPolicyBundleAgainstHistory(input: {
  readonly bundle: PrincipalPolicyBundle;
  readonly history: VerifiedPrincipalPolicyHistory;
}): Promise<KeyingVerificationResult<VerifiedPrincipalPolicy>> {
  return runVerifier(async () => {
    const bundle = structuredClone(input.bundle);
    const capability = input.history;
    const history = ownVerifiedPrincipalPolicyHistory(capability);
    if (
      !Array.isArray(bundle.previousStates) ||
      bundle.previousStates.length !== history.currentEntry.state.version - 1
    )
      throwVerification(
        "missing_dependency",
        "principal bundle history is incomplete",
      );
    const verified = await verifyPrincipalPolicyCurrent({
      current: {
        currentState: bundle.currentState,
        currentProjection: bundle.currentProjection,
        currentGrants: bundle.currentGrants,
        currentPayload: bundle.currentPayload,
        currentMemberEnvelopes: bundle.currentMemberEnvelopes,
      },
      history: capability,
    });
    if (!verified.ok) throw verified.error;
    const current = verified.value;
    const given = [
      ...bundle.previousStates,
      {
        state: current.state,
        projection: current.projection,
        grants: current.grants,
      },
    ];
    const scope = {
      principalType: current.principalType,
      principalId: current.principalId,
      indexRootHash: history.indexRootHash,
    };
    const entries =
      verifyBundleHistoryInCore(scope, given) ??
      (await verifyOversizedBundleHistory(
        current,
        history.indexRootHash,
        given,
      ));
    return makeVerifiedPrincipalPolicy({
      principalType: current.principalType,
      principalId: current.principalId,
      version: current.version,
      keyEpoch: current.keyEpoch,
      stateHash: current.stateHash,
      state: current.state,
      projection: current.projection,
      grants: current.grants,
      history: entries.map((entry) => ({
        state: entry.state,
        projection: [...entry.projection],
        grants: [...entry.grants],
      })),
      checkpoint: current.checkpoint,
    });
  });
}
