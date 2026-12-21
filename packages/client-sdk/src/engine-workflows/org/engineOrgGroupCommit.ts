import type {
  EngineRemoteGroupCommitBaseInput,
  EngineRemoteGroupCommitChange,
} from "@tearleads/core/engine-wasm";
import { PendingPrincipalMutationError } from "../../data/principals/principalMutationJournalRecord";
import type { EngineClient } from "../../engine";
import {
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import {
  buildSignerPublicKeysForRemat,
  mapRematUserTargets,
  resolveUncachedGrantUserTargets,
} from "./engineOrgContainerRemat";
import {
  assertJournalCommitted,
  type OrgMutationEnv,
} from "./engineOrgMutationEnv";
import {
  type LoadedOrgAndAdminsBundles,
  loadRemainingGroupPolicies,
} from "./engineOrgPolicyLoading";
import {
  type EngineGroupHead,
  parseEngineGroupHead,
} from "./enginePolicyMetadata";

interface CommittedGroupChange {
  /** The group's new policy head, or `null` once the group is deleted. */
  readonly groupHead: EngineGroupHead | null;
  readonly readModelApplied: boolean;
  readonly response: Readonly<Record<string, unknown>>;
}

const PENDING_JOURNAL_CONFLICT_MARKER =
  "pending principal mutation journal already exists";

/** Sends one group change, which the engine authors, signs and submits. */
export async function submitEngineGroupCommit(
  client: EngineClient,
  input: EngineRemoteGroupCommitBaseInput & EngineRemoteGroupCommitChange,
  failureMessage: string,
): Promise<CommittedGroupChange> {
  let outcome: Readonly<Record<string, unknown>>;
  try {
    outcome = await runEngineRemoteOrgWorkflow(client, input);
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.toLowerCase().includes(PENDING_JOURNAL_CONFLICT_MARKER)
    ) {
      throw new PendingPrincipalMutationError({ cause: error });
    }
    throw error;
  }
  const response = assertJournalCommitted(outcome, failureMessage);
  const groupHead = readRecordField(outcome, "groupHead");
  return {
    groupHead: groupHead == null ? null : parseEngineGroupHead(groupHead),
    readModelApplied: readRecordField(outcome, "readModelApplied") === true,
    response,
  };
}

/**
 * Commits one change to a group, building on the policies in `orgContext`.
 *
 * The engine builds on the policies it has verified and cached. A commit that
 * rewrites containers reads every group in the directory, since any of them may
 * hold a grant to one, so `loadedGroupIds` names those already loaded.
 */
export async function commitEngineGroupChange(input: {
  readonly change: EngineRemoteGroupCommitChange;
  readonly env: OrgMutationEnv;
  readonly failureMessage: string;
  readonly groupId: string;
  readonly loadedGroupIds: ReadonlyArray<string>;
  readonly orgContext: LoadedOrgAndAdminsBundles;
  readonly rewritesContainers: boolean;
}): Promise<CommittedGroupChange> {
  const { env, groupId, orgContext } = input;
  if (input.rewritesContainers) {
    await loadRemainingGroupPolicies(env, orgContext, input.loadedGroupIds);
    await resolveUncachedGrantUserTargets(env);
  }
  return submitEngineGroupCommit(
    env.client,
    {
      ...input.change,
      author: env.credentials.author,
      callerKeys: env.callerKeys,
      groupId,
      organizationStateHash: orgContext.orgBundle.currentState.stateHash,
      ...(env.readModelCursor ? { readModelCursor: env.readModelCursor } : {}),
      scope: env.journalScope,
      signerPublicKeys: buildSignerPublicKeysForRemat(env, orgContext.signers),
      userTargets: mapRematUserTargets(env.targetCache.values()),
    },
    input.failureMessage,
  );
}
