import { PrincipalPolicyMutationResponseSchema } from "@tearleads/validators/response";
import type {
  OrganizationDirectoryAndGroups,
  OrganizationGroupSummary,
  Organizations,
} from "../../client";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { installMissingSyncCredentials } from "../engineLiveSyncCredentials";
import {
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
} from "../engineRemoteWorkflow";
import { isOutdatedOrganizationError } from "../engineRemoteWorkflowError";
import { cacheEngineCustomGroupName } from "./engineGroupNameHydration";
import {
  commitEngineGroupChange,
  runEngineGroupChange,
} from "./engineOrgGroupCommit";
import {
  type OrgMutationEnv,
  prepareOrgMutationEnv,
  reconcileAfterOrgMutation,
  resolveTargetsForUsers,
} from "./engineOrgMutationEnv";
import {
  type LoadedOrgAndAdminsBundles,
  loadDescriptorGroupBundle,
  loadOrgAndAdminsBundles,
} from "./engineOrgPolicyLoading";
import {
  canonicalGroupNameKey,
  type EngineOrgMetadataContainer,
  loadEngineOrgMetadataContainer,
  openEngineGroupName,
} from "./enginePolicyResolution";

async function assertSignedGroupNameAvailable(input: {
  readonly container: EngineOrgMetadataContainer;
  readonly env: OrgMutationEnv;
  readonly name: string;
  readonly orgContext: LoadedOrgAndAdminsBundles;
}): Promise<void> {
  const { container, env, name, orgContext } = input;
  const targetNameKey = canonicalGroupNameKey(name);
  for (const head of orgContext.descriptor.groupHeads) {
    const bundle =
      head.principalId === orgContext.descriptor.adminGroupId
        ? orgContext.adminsBundle
        : await loadDescriptorGroupBundle({
            env,
            pinnedStateHash: head.stateHash,
            principalId: head.principalId,
            signers: orgContext.signers,
          });
    const existingName = await openEngineGroupName({
      bundle,
      callerKeys: env.callerKeys,
      client: env.client,
      container,
      organizationId: env.organizationId,
    }).catch(() => null);
    if (
      existingName !== null &&
      canonicalGroupNameKey(existingName) === targetNameKey
    ) {
      throw new Error(
        "Another signed group in this organization already carries this name",
      );
    }
  }
}

async function resolveAdminTargets(
  env: OrgMutationEnv,
  orgContext: LoadedOrgAndAdminsBundles,
): Promise<void> {
  await resolveTargetsForUsers(
    env,
    orgContext.adminsBundle.currentProjection.map((m) => m.userId),
  );
}

function readGroupCreatedAt(
  response: Readonly<Record<string, unknown>>,
): string {
  const rawGroup = readRecordField(response, "group");
  const createdAt = isPlainRecord(rawGroup)
    ? readNonEmptyString(readRecordField(rawGroup, "createdAt"))
    : null;
  return createdAt ?? new Date().toISOString();
}

async function commitNewGroup(env: OrgMutationEnv, name: string) {
  const orgContext = await loadOrgAndAdminsBundles(env);
  const container = await loadEngineOrgMetadataContainer(
    env.client,
    env.organizationId,
  );
  await assertSignedGroupNameAvailable({ container, env, name, orgContext });
  // The engine verifies the metadata container against every group in the
  // directory, which the check above has loaded.
  const groupId = crypto.randomUUID();
  await resolveAdminTargets(env, orgContext);
  const committed = await commitEngineGroupChange({
    change: {
      metadataProjection: container.projection,
      name,
      operation: "createGroup",
    },
    env,
    failureMessage: "Group could not be created",
    groupId,
    loadedGroupIds: [],
    orgContext,
    rewritesContainers: false,
  });
  return { ...committed, groupId };
}

export async function createEngineOrganizationGroup(input: {
  readonly apiBaseUrl: string;
  readonly client: EngineClient;
  readonly name: string;
  readonly tearleads: Tearleads;
}): Promise<
  OrganizationGroupSummary & {
    readonly directoryAndGroups: OrganizationDirectoryAndGroups | null;
  }
> {
  const env = await prepareOrgMutationEnv(
    input.client,
    input.tearleads,
    input.apiBaseUrl,
  );
  const { groupHead, groupId, readModelApplied, response } =
    await commitNewGroup(env, input.name).catch((error: unknown) => {
      // Another device changed the organization after this one read it.
      if (!isOutdatedOrganizationError(error)) throw error;
      env.targetCache.clear();
      return commitNewGroup(env, input.name);
    });
  if (!groupHead) {
    throw new Error("Group could not be created");
  }
  const trimmedName = input.name.trim();
  cacheEngineCustomGroupName(
    env.client,
    groupId,
    groupHead.stateHash,
    trimmedName,
  );
  const directoryAndGroups = await reconcileAfterOrgMutation(
    env,
    readModelApplied,
  );
  return {
    createdAt: readGroupCreatedAt(response),
    currentState: {
      keyEpoch: groupHead.keyEpoch,
      keyFingerprint: groupHead.keyFingerprint,
      memberCount: 0,
      stateHash: groupHead.stateHash,
      version: groupHead.version,
    },
    directoryAndGroups,
    groupId,
    isBuiltin: false,
    name: trimmedName,
    nameUnreadable: false,
    organizationId: env.organizationId,
  };
}

/** The engine reads the directory and signs. The page only names the group. */
export async function deleteEngineOrganizationGroup(input: {
  readonly apiBaseUrl: string;
  readonly client: EngineClient;
  readonly groupId: string;
  readonly tearleads: Tearleads;
}): ReturnType<Organizations["deleteGroup"]> {
  const env = await prepareOrgMutationEnv(
    input.client,
    input.tearleads,
    input.apiBaseUrl,
  );
  await installMissingSyncCredentials(env.client, env.credentials);
  const committed = await runEngineGroupChange(
    env.client,
    {
      author: env.credentials.author,
      groupId: input.groupId,
      operation: "deleteGroup",
      ...(env.readModelCursor ? { readModelCursor: env.readModelCursor } : {}),
      scope: env.journalScope,
    },
    "Group could not be deleted",
  );
  await reconcileAfterOrgMutation(env, committed?.readModelApplied === true);
  return {
    deleted: true,
    groupId: input.groupId,
    organizationId: env.organizationId,
    organizationPolicy: committed
      ? PrincipalPolicyMutationResponseSchema.parse(
          readRecordField(committed.response, "organizationPolicy"),
        )
      : null,
  };
}
