import type {
  EngineRemoteGroupCommitBaseInput,
  EngineRemoteGroupCommitChange,
} from "@tearleads/core/engine-wasm";
import {
  GroupShareNameMismatchError,
  PendingPrincipalMutationError,
} from "../../data/principals/principalMutationJournalRecord";
import type { EngineClient } from "../../engine";
import {
  EngineRemoteWorkflowError,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import { throwUnlessVouchedFor } from "./engineContainerShareHelpers";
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

type GroupCommitInput = EngineRemoteGroupCommitBaseInput &
  EngineRemoteGroupCommitChange;

async function runGroupCommit(
  client: EngineClient,
  input: GroupCommitInput,
): Promise<Readonly<Record<string, unknown>>> {
  try {
    return await runEngineRemoteOrgWorkflow(client, input);
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.toLowerCase().includes(PENDING_JOURNAL_CONFLICT_MARKER)
    ) {
      throw new PendingPrincipalMutationError({ cause: error });
    }
    throw error;
  }
}

function readCommitted(
  outcome: Readonly<Record<string, unknown>>,
  failureMessage: string,
): CommittedGroupChange {
  const response = assertJournalCommitted(outcome, failureMessage);
  const groupHead = readRecordField(outcome, "groupHead");
  return {
    groupHead: groupHead == null ? null : parseEngineGroupHead(groupHead),
    readModelApplied: readRecordField(outcome, "readModelApplied") === true,
    response,
  };
}

/** Sends one group change, which the engine authors, signs and submits. */
export async function submitEngineGroupCommit(
  client: EngineClient,
  input: GroupCommitInput,
  failureMessage: string,
): Promise<CommittedGroupChange> {
  return readCommitted(await runGroupCommit(client, input), failureMessage);
}

/** One run reads about 40 groups or 20 people, so this is enough for some thousands. */
const MAX_RUNS = 100;
const MAX_DIVERGED_RUNS = 3;

/** Throws if the engine sent nothing because the change is not what the user meant. */
function throwIfRefused(
  input: GroupCommitInput,
  outcome: Readonly<Record<string, unknown>>,
): void {
  if (input.operation === "addUserToGroup") {
    throwUnlessVouchedFor(outcome, input.userId);
  }
  if (readRecordField(outcome, "outcome") === "other_group_name") {
    throw new GroupShareNameMismatchError(
      "The signed name of the group is not the one that was chosen",
    );
  }
}

/**
 * Makes one group change that the engine plans itself: it reads the policies and the
 * people, and starts over if somebody else was faster. It takes several runs if there are
 * many groups or people. Returns null if there was nothing left to change.
 *
 * Throws `GroupShareNameMismatchError` if the group is not called what the user chose it by,
 * and `UnverifiedUserIdentityError` if nobody vouches for whoever is to join it.
 */
export async function runEngineGroupChange(
  client: EngineClient,
  input: GroupCommitInput,
  failureMessage: string,
): Promise<CommittedGroupChange | null> {
  let diverged = 0;
  for (let run = 0; run < MAX_RUNS; run += 1) {
    let outcome: Readonly<Record<string, unknown>>;
    try {
      outcome = await runGroupCommit(client, input);
    } catch (error) {
      // Live sync has learned something in the middle of the run. Nothing was sent yet.
      const isDiverged =
        error instanceof EngineRemoteWorkflowError &&
        error.errorCode === "replay_diverged";
      if (!isDiverged || diverged >= MAX_DIVERGED_RUNS) throw error;
      diverged += 1;
      continue;
    }
    throwIfRefused(input, outcome);
    const answer = readRecordField(outcome, "outcome");
    if (answer === "already_so") return null;
    if (answer !== "continue") return readCommitted(outcome, failureMessage);
  }
  throw new Error(failureMessage);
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
