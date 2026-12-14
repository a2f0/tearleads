import type {
  EngineClient,
  OrganizationDirectoryAndGroups,
  OrganizationGroupSummary,
  Organizations,
  Tearleads,
} from "@tearleads/client-sdk";
import {
  type PrincipalPolicyBundleResponse,
  PrincipalPolicyMutationResponseSchema,
} from "@tearleads/validators/response";
import { cacheEngineCustomGroupName } from "../../providers/engine/engineGroupNameHydration";
import {
  canonicalGroupNameKey,
  decryptEngineSignedGroupName,
  type EngineOrgMetadataKeyring,
  loadEngineOrgMetadataKeyring,
} from "../../providers/engine/enginePolicyResolution";
import {
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../../providers/engine/engineRemoteWorkflow";
import {
  assertJournalCommitted,
  buildOrgJournalSubmissionBase,
  type OrgMutationEnv,
  prepareOrgMutationEnv,
  reconcileAfterOrgMutation,
  resolveTargetsForUsers,
} from "./engineOrgMutationEnv";
import {
  buildEngineInitialGroupPolicy,
  buildEngineOrgDirectorySuccessor,
  policyHeadFromBundle,
  policyHeadFromRequest,
  removeDescriptorGroupHead,
  replaceDescriptorGroupHead,
} from "./engineOrgPolicyBuilders";
import {
  type LoadedOrgAndAdminsBundles,
  loadDescriptorGroupBundle,
  loadOrgAndAdminsBundles,
} from "./engineOrgPolicyLoading";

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

async function buildCreateGroupPolicies(input: {
  readonly env: OrgMutationEnv;
  readonly groupId: string;
  readonly keyring: EngineOrgMetadataKeyring;
  readonly name: string;
  readonly orgContext: LoadedOrgAndAdminsBundles;
}) {
  const { env, groupId, keyring, name, orgContext } = input;
  const adminsHead = policyHeadFromBundle(orgContext.adminsBundle);
  if (adminsHead.principalType !== "group") {
    throw new Error("Admins policy head is invalid");
  }
  const initialGroupPolicy = await buildEngineInitialGroupPolicy({
    externalAuthority: { ...adminsHead, principalType: "group" },
    groupId,
    metadataKey: keyring.current,
    name,
    signer: env.signer,
  });
  const nextGroupHead = await policyHeadFromRequest(initialGroupPolicy);
  const adminTargets = await resolveTargetsForUsers(
    env,
    orgContext.adminsBundle.currentProjection.map((m) => m.userId),
  );
  const organizationPolicy = await buildEngineOrgDirectorySuccessor({
    adminProjection: orgContext.adminsBundle.currentProjection,
    adminTargets,
    client: env.client,
    currentOrg: orgContext.orgBundle,
    nextDescriptor: replaceDescriptorGroupHead(
      orgContext.descriptor,
      nextGroupHead,
    ),
    signer: env.signer,
    unwrapSecretKeys: env.unwrapSecretKeys,
  });
  return { initialGroupPolicy, nextGroupHead, organizationPolicy };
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
  const { initialGroupPolicy, nextGroupHead, organizationPolicy } =
    await buildCreateGroupPolicies({
      env,
      groupId,
      keyring,
      name: input.name,
      orgContext,
    });
  const outcome = await runEngineRemoteOrgWorkflow(env.client, {
    ...buildOrgJournalSubmissionBase(env, groupId),
    operation: "createGroup",
    request: { groupId, initialGroupPolicy, organizationPolicy },
  });
  const response = assertJournalCommitted(
    outcome,
    "Group could not be created",
  );
  const trimmedName = input.name.trim();
  cacheEngineCustomGroupName(
    env.client,
    groupId,
    nextGroupHead.stateHash,
    trimmedName,
  );
  const directoryAndGroups = await reconcileAfterOrgMutation(
    env,
    readRecordField(outcome, "readModelApplied") === true,
  );
  return {
    createdAt: readGroupCreatedAt(response),
    currentState: {
      keyEpoch: nextGroupHead.keyEpoch,
      keyFingerprint: nextGroupHead.keyFingerprint,
      memberCount: 0,
      stateHash: nextGroupHead.stateHash,
      version: nextGroupHead.version,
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
  const { adminsBundle, descriptor, orgBundle } =
    await loadOrgAndAdminsBundles(env);
  const adminTargets = await resolveTargetsForUsers(
    env,
    adminsBundle.currentProjection.map((m) => m.userId),
  );
  const organizationPolicy = await buildEngineOrgDirectorySuccessor({
    adminProjection: adminsBundle.currentProjection,
    adminTargets,
    client: env.client,
    currentOrg: orgBundle,
    nextDescriptor: removeDescriptorGroupHead(descriptor, input.groupId),
    signer: env.signer,
    unwrapSecretKeys: env.unwrapSecretKeys,
  });
  const outcome = await runEngineRemoteOrgWorkflow(env.client, {
    ...buildOrgJournalSubmissionBase(env, input.groupId),
    operation: "deleteGroup",
    request: { organizationPolicy },
  });
  const response = assertJournalCommitted(
    outcome,
    "Group could not be deleted",
  );
  await reconcileAfterOrgMutation(
    env,
    readRecordField(outcome, "readModelApplied") === true,
  );
  return {
    deleted: true,
    groupId: input.groupId,
    organizationId: env.organizationId,
    organizationPolicy: PrincipalPolicyMutationResponseSchema.parse(
      readRecordField(response, "organizationPolicy"),
    ),
  };
}
