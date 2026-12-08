import { ordered } from "../../principalState/principalCollectionKeying";
import { encodeArtifactJson } from "../core/artifactJson";
import { throwCoreRefusal } from "../core/coreRefusal";
import { principalKeyingClient } from "../core/principalKeyingClient";
import { crossPolicyChainEntry } from "./principalPolicyCrossing";
import {
  orderedEntry,
  STEP_BOUND,
  streamDetachedEntry,
} from "./principalPolicyStreamCrossing";
import type {
  NormalizedPrincipalPolicyStateChainEntry,
  PrincipalPolicyStateChainEntry,
} from "./principalPolicyTypes";

/**
 * An entry too long for one keying request: its projection and grants stream
 * through `@tearleads/core` via `StepPrincipalPolicy` into detached summaries,
 * then `NormalizePrincipalPolicyChainEntry` verifies the state and commitments.
 */
function normalizeDetachedPolicyChainEntry(
  entry: PrincipalPolicyStateChainEntry,
): NormalizedPrincipalPolicyStateChainEntry {
  const streamed = streamDetachedEntry(entry);
  const { outcome } = principalKeyingClient.normalizePrincipalPolicyChainEntry({
    entry: encodeArtifactJson(streamed.crossed, STEP_BOUND),
  });
  if (outcome.case !== "order") {
    return throwCoreRefusal(outcome.value);
  }
  return orderedEntry(
    streamed,
    outcome.value,
    "@tearleads/core accepted a chain entry that holds no state",
  );
}

/**
 * The entry, once its state hashes to the hash it is given with and commits
 * to its projection and its grants. `@tearleads/core` reads the entry in one
 * crossing when it fits, or via detached streamed summaries when oversized.
 */
export async function normalizePrincipalPolicyStateChainEntry(
  entry: PrincipalPolicyStateChainEntry,
): Promise<NormalizedPrincipalPolicyStateChainEntry> {
  const crossed = crossPolicyChainEntry(entry);
  if (!crossed) {
    return normalizeDetachedPolicyChainEntry(entry);
  }
  const { outcome } = principalKeyingClient.normalizePrincipalPolicyChainEntry({
    entry: crossed.artifact,
  });
  if (outcome.case !== "order") {
    return throwCoreRefusal(outcome.value);
  }
  if (!crossed.state) {
    throw new Error(
      "@tearleads/core accepted a chain entry that holds no state",
    );
  }
  return {
    state: crossed.state,
    projection: ordered(crossed.projection, outcome.value.projection),
    grants: ordered(crossed.grants, outcome.value.grants),
  };
}
