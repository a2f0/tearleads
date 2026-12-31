import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import type { PrincipalHistoryVerificationKind } from "@tearleads/api-shared/schema";
import type {
  ReferencedPrincipalHead,
  VerifiedPrincipalPolicyHistory,
} from "@tearleads/crypto";
import { beginPrincipalHistoryVerification } from "../../../utils/principalHistoryWork";
import { preparePrincipalHistory } from "./preparePrincipalHistory";
import {
  principalHistoryExecutionBudget,
  requirePrincipalHistoryContinuation,
} from "./principalHistoryExecution";
import type { PrincipalHistoryReads } from "./principalHistoryResume";

/** Reuse a verified prefix or yield to preparation outside the transaction. */
export async function getVerifiedPrincipalHistory(
  executor: DatabaseSession,
  head: ReferencedPrincipalHead,
  retainedReferences: readonly ReferencedPrincipalHead[],
  kind: PrincipalHistoryVerificationKind = "policy",
  reads: PrincipalHistoryReads = {},
): Promise<VerifiedPrincipalPolicyHistory> {
  beginPrincipalHistoryVerification();
  let prepared = await preparePrincipalHistory(executor, {
    head,
    kind,
    retainedReferences,
    budget: principalHistoryExecutionBudget(head),
    ...reads,
  });
  while (!prepared.complete) {
    requirePrincipalHistoryContinuation(prepared.request);
    prepared = await preparePrincipalHistory(executor, {
      head,
      kind,
      retainedReferences,
      budget: principalHistoryExecutionBudget(head),
      ...reads,
    });
  }
  return prepared.history;
}
