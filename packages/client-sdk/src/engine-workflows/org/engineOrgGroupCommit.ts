import type {
  EnginePolicyJournalScope,
  EngineRemoteGroupCommitBaseInput,
  EngineRemoteGroupCommitChange,
} from "@tearleads/core/engine-wasm";
import type { ReferencedPrincipalHead } from "@tearleads/crypto";
import {
  GroupShareNameMismatchError,
  PendingPrincipalMutationError,
} from "../../data/principals/principalMutationJournalRecord";
import type { EngineClient } from "../../engine";
import {
  type OpenRootIdentityBinding,
  runWithOptionalEngineRootIdentity,
} from "../auth/engineOpenIdentity";
import {
  authorUsesOpenRootIdentity,
  installMissingSyncCredentials,
} from "../engineLiveSyncCredentials";
import {
  EngineRemoteWorkflowError,
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import { throwUnlessVouchedFor } from "./engineContainerShareHelpers";
import {
  assertJournalCommitted,
  type OrgMutationEnv,
} from "./engineOrgMutationEnv";
import {
  listOrganizationFolders,
  syncEngineOrgReadModelOnce,
} from "./engineOrgQueries";

type GroupHead = ReferencedPrincipalHead & { readonly principalType: "group" };

interface CommittedGroupChange {
  /** The group's new policy head, or `null` once the group is deleted. */
  readonly groupHead: GroupHead | null;
  readonly readModelApplied: boolean;
  readonly response: Readonly<Record<string, unknown>>;
}

type GroupCommitInput = EngineRemoteGroupCommitBaseInput &
  EngineRemoteGroupCommitChange;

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

/**
 * Throws if the engine did not make the change: it is not what the user meant, or nobody
 * knows what became of an earlier one.
 */
function throwIfRefused(
  input: GroupCommitInput,
  outcome: Readonly<Record<string, unknown>>,
): void {
  if (input.operation === "addUserToGroup") {
    throwUnlessVouchedFor(outcome, input.userId);
  }
  const answer = readRecordField(outcome, "outcome");
  if (answer === "earlier_change_open") {
    const reason = readNonEmptyString(readRecordField(outcome, "error"));
    throw new PendingPrincipalMutationError({
      cause: new Error(reason ?? "The server gave no answer"),
    });
  }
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

/** Reads who is in the organization and its groups. Whoever needs it later asks once more. */
export async function readOrganizationAgain(
  client: EngineClient,
  scope: Pick<EnginePolicyJournalScope, "organizationId" | "userId">,
): Promise<void> {
  const { organizationId, userId } = scope;
  await syncEngineOrgReadModelOnce(client, organizationId, userId).catch(
    () => undefined,
  );
}

/** Does what the engine needs before it goes on after `answer`. False if it is done. */
async function preparesNextRun(
  client: EngineClient,
  { organizationId, userId }: EnginePolicyJournalScope,
  answer: unknown,
): Promise<boolean> {
  if (answer === "earlier_change_settled") {
    // The user sees what became of it, even if this change is refused.
    await readOrganizationAgain(client, { organizationId, userId });
    return true;
  }
  if (answer === "not_ready") {
    // As in the first moments of a new device, or of a new member.
    await listOrganizationFolders(client, organizationId);
    return true;
  }
  return answer === "continue";
}

function dispatchGroupChangeRun(
  client: EngineClient,
  input: GroupCommitInput,
  usesOpenRoot: boolean,
  openRoot: OpenRootIdentityBinding | undefined,
): Promise<Readonly<Record<string, unknown>>> {
  if (!openRoot) return runEngineRemoteOrgWorkflow(client, input);
  return runWithOptionalEngineRootIdentity(
    client,
    openRoot.identity,
    usesOpenRoot,
    openRoot.isCurrent,
    (hooks) => runEngineRemoteOrgWorkflow(client, input, hooks),
  );
}

/**
 * Makes one group change that the engine plans itself: it finds out what became of an
 * earlier one whose answer never came, reads the policies and the people, and starts over if
 * somebody else was faster. It takes several runs if an earlier change was saved, or if there
 * are many groups or people. Returns null if there was nothing left to change.
 *
 * Throws `PendingPrincipalMutationError` while nobody knows what became of the earlier one.
 * Throws `GroupShareNameMismatchError` if the group is not called what the user chose it by,
 * and `UnverifiedUserIdentityError` if nobody vouches for whoever is to join it.
 */
export async function runEngineGroupChange(
  client: EngineClient,
  input: GroupCommitInput,
  failureMessage: string,
  openRoot?: OpenRootIdentityBinding | undefined,
): Promise<CommittedGroupChange | null> {
  const usesOpenRoot = authorUsesOpenRootIdentity(input.author);
  let diverged = 0;
  let hasListedFolders = false;
  for (let run = 0; run < MAX_RUNS; run += 1) {
    let outcome: Readonly<Record<string, unknown>>;
    try {
      outcome = await dispatchGroupChangeRun(
        client,
        input,
        usesOpenRoot,
        openRoot,
      );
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
    const isUnknownStill = answer === "not_ready" && hasListedFolders;
    hasListedFolders ||= answer === "not_ready";
    if (
      isUnknownStill ||
      !(await preparesNextRun(client, input.scope, answer))
    ) {
      return readCommitted(outcome, input.operation, failureMessage);
    }
  }
  throw new Error(failureMessage);
}

/** Makes one group change in the open organization, as `runEngineGroupChange` does. */
export async function changeEngineGroup(
  env: Pick<
    OrgMutationEnv,
    "client" | "credentials" | "journalScope" | "openRoot" | "readModelCursor"
  >,
  change: EngineRemoteGroupCommitChange & { readonly groupId: string },
  failureMessage: string,
): Promise<CommittedGroupChange | null> {
  await installMissingSyncCredentials(
    env.client,
    env.credentials,
    env.openRoot,
  );
  return runEngineGroupChange(
    env.client,
    {
      ...change,
      author: env.credentials.author,
      ...(env.readModelCursor ? { readModelCursor: env.readModelCursor } : {}),
      scope: env.journalScope,
    },
    failureMessage,
    env.openRoot,
  );
}
