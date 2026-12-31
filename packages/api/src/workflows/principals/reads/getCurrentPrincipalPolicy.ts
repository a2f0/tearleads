import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import type { PrincipalHistoryVerificationKind } from "@tearleads/api-shared/schema";
import {
  type ReferencedPrincipalHead,
  type VerifiedPrincipalPolicyCurrent,
  type VerifiedPrincipalPolicyHistory,
  verifyPrincipalPolicyBundleAgainstHistory,
  verifyPrincipalPolicyCurrent,
} from "@tearleads/crypto";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import type { PrincipalPolicyArtifactRead } from "../../../access/read/principalPolicyArtifacts";
import {
  getCurrentPrincipalState,
  type StoredPrincipalState,
} from "../../../access/read/principalStateStore";
import { getVerifiedPrincipalHistory } from "../history/getVerifiedPrincipalHistory";
import { principalHistoryError } from "../history/principalHistoryRecords";
import {
  buildPrincipalPolicyCurrentForStateWithExecutor,
  buildPrincipalPolicyForStateWithExecutor,
} from "../principalPolicyBundleRecords";

export interface VerifiedPrincipalPolicyCurrentBundle {
  readonly bundle: Omit<PrincipalPolicyBundleResponse, "previousStates">;
  readonly policy: VerifiedPrincipalPolicyCurrent;
}

export async function getVerifiedPrincipalPolicyForStateWithExecutor(
  executor: DatabaseSession,
  currentState: StoredPrincipalState,
  retainedReferences: readonly ReferencedPrincipalHead[] = [],
): Promise<VerifiedPrincipalPolicyCurrentBundle> {
  const { bundle, policy } = await verifyCurrent(
    executor,
    currentState,
    retainedReferences,
    "policy",
  );
  return { bundle, policy };
}

async function verifyCurrent(
  executor: DatabaseSession,
  currentState: StoredPrincipalState,
  retainedReferences: readonly ReferencedPrincipalHead[],
  kind: PrincipalHistoryVerificationKind,
): Promise<
  VerifiedPrincipalPolicyCurrentBundle & {
    readonly history: VerifiedPrincipalPolicyHistory;
  }
> {
  const artifactRead: PrincipalPolicyArtifactRead = {
    stateHash: currentState.stateHash,
  };
  const history = await getVerifiedPrincipalHistory(
    executor,
    currentState,
    retainedReferences,
    kind,
    { artifactRead },
  );
  const authority = currentState.externalAuthority;
  if (
    kind === "policy" &&
    authority &&
    authority.principalId !== currentState.principalId
  ) {
    const currentAuthority = await getCurrentPrincipalState(
      "group",
      authority.principalId,
      executor,
    );
    if (!currentAuthority)
      throw principalHistoryError("authority", "external authority is missing");
    await verifyCurrent(executor, currentAuthority, [authority], "authority");
  }
  const bundle = await buildPrincipalPolicyCurrentForStateWithExecutor(
    executor,
    currentState,
    history,
    artifactRead,
  );
  const verified = await verifyPrincipalPolicyCurrent({
    current: bundle,
    history,
  });
  if (!verified.ok) throw principalHistoryError(kind, verified.error.message);
  return { bundle, policy: verified.value, history };
}

/** Verify using transaction-local progress; only committed progress is published. */
export async function verifyStoredPrincipalPolicyForStateWithExecutor(
  executor: DatabaseSession,
  currentState: StoredPrincipalState,
): Promise<VerifiedPrincipalPolicyCurrent> {
  return (
    await getVerifiedPrincipalPolicyForStateWithExecutor(executor, currentState)
  ).policy;
}

export async function getPrincipalPolicyForStateWithExecutor(
  executor: DatabaseSession,
  currentState: StoredPrincipalState,
): Promise<PrincipalPolicyBundleResponse> {
  const { history, bundle: current } = await verifyCurrent(
    executor,
    currentState,
    [],
    "policy",
  );
  const bundle = await buildPrincipalPolicyForStateWithExecutor(
    executor,
    currentState,
    current,
  );
  const verified = await verifyPrincipalPolicyBundleAgainstHistory({
    bundle,
    history,
  });
  if (!verified.ok)
    throw principalHistoryError("policy", verified.error.message);
  return bundle;
}
