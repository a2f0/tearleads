import type {
  EngineRemoteGroupCommitBaseInput,
  EngineRemoteGroupCommitChange,
} from "@tearleads/core/engine-wasm";
import type { ReferencedPrincipalHead } from "@tearleads/crypto";
import {
  GroupShareNameMismatchError,
  PendingPrincipalMutationError,
} from "../../data/principals/principalMutationJournalRecord";
import type { EngineClient } from "../../engine";
import { installMissingSyncCredentials } from "../engineLiveSyncCredentials";
import {
  EngineRemoteWorkflowError,
  isPlainRecord,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import { throwUnlessVouchedFor } from "./engineContainerShareHelpers";
import {
  assertJournalCommitted,
  type OrgMutationEnv,
} from "./engineOrgMutationEnv";
import { listOrganizationFolders } from "./engineOrgQueries";

type GroupHead = ReferencedPrincipalHead & { readonly principalType: "group" };

interface CommittedGroupChange {
  /** The group's new policy head, or `null` once the group is deleted. */
  readonly groupHead: GroupHead | null;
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

function parseGroupHead(entry: unknown): GroupHead {
  if (!isPlainRecord(entry)) throw new Error("Group policy head is invalid");
  const principalType = readRecordField(entry, "principalType");
  const principalId = readRecordField(entry, "principalId");
  const version = readRecordField(entry, "version");
  const keyEpoch = readRecordField(entry, "keyEpoch");
  const stateHash = readRecordField(entry, "stateHash");
  const keyFingerprint = readRecordField(entry, "keyFingerprint");
  if (
    principalType !== "group" ||
    typeof principalId !== "string" ||
    typeof version !== "number" ||
    typeof keyEpoch !== "number" ||
    typeof stateHash !== "string" ||
    typeof keyFingerprint !== "string"
  ) {
    throw new Error("Group policy head is invalid");
  }
  return {
    keyEpoch,
    keyFingerprint,
    principalId,
    principalType,
    stateHash,
    version,
  };
}

function readCommitted(
  outcome: Readonly<Record<string, unknown>>,
  operation: string,
  failureMessage: string,
): CommittedGroupChange {
  const response = assertJournalCommitted(outcome, operation, failureMessage);
  const groupHead = readRecordField(outcome, "groupHead");
  return {
    groupHead: groupHead == null ? null : parseGroupHead(groupHead),
    readModelApplied: readRecordField(outcome, "readModelApplied") === true,
    response,
  };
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
  const answer = readRecordField(outcome, "outcome");
  if (answer === "other_group_name") {
    throw new GroupShareNameMismatchError(
      "The signed name of the group is not the one that was chosen",
    );
  }
  if (answer === "name_in_use") {
    throw new Error(
      "Another signed group in this organization already carries this name",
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
  let hasListedFolders = false;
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
    if (answer === "not_ready" && !hasListedFolders) {
      // As in the first moments of a new device, or of a new member.
      hasListedFolders = true;
      await listOrganizationFolders(client, input.scope.organizationId);
      continue;
    }
    if (answer !== "continue") {
      return readCommitted(outcome, input.operation, failureMessage);
    }
  }
  throw new Error(failureMessage);
}

/** Makes one group change in the open organization, as `runEngineGroupChange` does. */
export async function changeEngineGroup(
  env: Pick<
    OrgMutationEnv,
    "client" | "credentials" | "journalScope" | "readModelCursor"
  >,
  change: EngineRemoteGroupCommitChange & { readonly groupId: string },
  failureMessage: string,
): Promise<CommittedGroupChange | null> {
  await installMissingSyncCredentials(env.client, env.credentials);
  return runEngineGroupChange(
    env.client,
    {
      ...change,
      author: env.credentials.author,
      ...(env.readModelCursor ? { readModelCursor: env.readModelCursor } : {}),
      scope: env.journalScope,
    },
    failureMessage,
  );
}
