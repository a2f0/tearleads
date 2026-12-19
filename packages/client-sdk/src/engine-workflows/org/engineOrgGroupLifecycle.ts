import {
  type PrincipalPolicyBundleResponse,
  PrincipalPolicyMutationResponseSchema,
} from "@tearleads/validators/response";
import type {
  OrganizationDirectoryAndGroups,
  OrganizationGroupSummary,
  Organizations,
} from "../../client";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import {
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
} from "../engineRemoteWorkflow";
import { cacheEngineCustomGroupName } from "./engineGroupNameHydration";
import { commitEngineGroupChange } from "./engineOrgGroupCommit";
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
  decryptEngineSignedGroupName,
  type EngineOrgMetadataKeyring,
  encryptEngineGroupName,
  loadEngineOrgMetadataKeyring,
} from "./enginePolicyResolution";

async function tryDecryptSignedGroupName(
  bundle: PrincipalPolicyBundleResponse,
  organizationId: string,
  keyring: EngineOrgMetadataKeyring,
): Promise<string | null> {
  try {
    return await decryptEngineSignedGroupName(bundle, organizationId, keyring);
  } catch {
    return null;
  }
}

async function assertSignedGroupNameAvailable(input: {
  readonly env: OrgMutationEnv;
  readonly keyring: EngineOrgMetadataKeyring;
  readonly name: string;
  readonly orgContext: LoadedOrgAndAdminsBundles;
}): Promise<void> {
  const { env, keyring, name, orgContext } = input;
  const targetNameKey = canonicalGroupNameKey(name);
  for (const head of orgContext.descriptor.groupHeads) {
    const bundle =
      head.principalId === orgContext.descriptor.adminGroupId
        ? orgContext.adminsBundle
        : await loadDescriptorGroupBundle({
            adminsExternalAuthority: orgContext.adminsExternalAuthority,
            env,
            pinnedStateHash: head.stateHash,
            principalId: head.principalId,
            signers: orgContext.signers,
          });
    const existingName = await tryDecryptSignedGroupName(
      bundle,
      env.organizationId,
      keyring,
    );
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
  const orgContext = await loadOrgAndAdminsBundles(env);
  const keyring = await loadEngineOrgMetadataKeyring({
    callerKeys: env.callerKeys,
    client: env.client,
    organizationId: env.organizationId,
  });
  await assertSignedGroupNameAvailable({
    env,
    keyring,
    name: input.name,
    orgContext,
  });
  const groupId = crypto.randomUUID();
  const payloadCiphertext = await encryptEngineGroupName(
    groupId,
    keyring.current,
    input.name,
  );
  await resolveAdminTargets(env, orgContext);
  const { groupHead, readModelApplied, response } =
    await commitEngineGroupChange({
      change: { operation: "createGroup", payloadCiphertext },
      env,
      failureMessage: "Group could not be created",
      groupId,
      loadedGroupIds: [],
      orgContext,
      rewritesContainers: false,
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
  const orgContext = await loadOrgAndAdminsBundles(env);
  await resolveAdminTargets(env, orgContext);
  const { readModelApplied, response } = await commitEngineGroupChange({
    change: { operation: "deleteGroup" },
    env,
    failureMessage: "Group could not be deleted",
    groupId: input.groupId,
    loadedGroupIds: [],
    orgContext,
    rewritesContainers: false,
  });
  await reconcileAfterOrgMutation(env, readModelApplied);
  return {
    deleted: true,
    groupId: input.groupId,
    organizationId: env.organizationId,
    organizationPolicy: PrincipalPolicyMutationResponseSchema.parse(
      readRecordField(response, "organizationPolicy"),
    ),
  };
}
