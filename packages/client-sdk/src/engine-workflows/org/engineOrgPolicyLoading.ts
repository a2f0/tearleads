import type { EngineRemotePolicyHistorySignerInput } from "@tearleads/core/engine-wasm";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import { cacheEngineCustomGroupName } from "./engineGroupNameHydration";
import {
  type OrgMutationEnv,
  resolveTargetsForUsers,
} from "./engineOrgMutationEnv";
import {
  canonicalGroupNameKey,
  collectEnginePolicySigners,
  decryptEngineSignedGroupName,
  type EngineOrgAuthorityDescriptor,
  type EngineOrgMetadataKeyring,
  loadEngineOrgMetadataKeyring,
  loadEnginePrincipalPolicyBundle,
  loadEnginePrincipalPolicyHistory,
  parseEngineOrgAuthorityDescriptor,
  resolveEngineUserEncryptionTarget,
} from "./enginePolicyResolution";

export interface LoadedOrgAndAdminsBundles {
  readonly adminsBundle: PrincipalPolicyBundleResponse;
  readonly adminsExternalAuthority:
    | Readonly<Record<string, unknown>>
    | undefined;
  readonly descriptor: EngineOrgAuthorityDescriptor;
  readonly orgBundle: PrincipalPolicyBundleResponse;
  readonly signers: ReadonlyArray<EngineRemotePolicyHistorySignerInput>;
}

async function collectSignersForEnv(
  env: OrgMutationEnv,
): Promise<ReadonlyArray<EngineRemotePolicyHistorySignerInput>> {
  const callerDeviceSigner = env.journalScope.deviceSigner
    ? {
        fingerprint: env.journalScope.signingFingerprint,
        publicKeyBase64: env.credentials.author.signerPublicKeyBase64,
        userId: env.userId,
      }
    : null;
  return collectEnginePolicySigners({
    apiBaseUrl: env.apiBaseUrl,
    callerDeviceSigner,
    callerRootSigner: {
      signingKeyFingerprint: env.rootSigningFingerprint,
      signingPublicKeyBase64: env.rootSigningPublicKeyBase64,
      userId: env.userId,
    },
    client: env.client,
    directoryUsers: env.readModel.directoryUsers,
    resolvedTargets: env.targetCache,
  });
}

function isMissingSignerKeyError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.includes("signer public key is unavailable")
  );
}

async function resolveAdminTargetsForEnv(env: OrgMutationEnv): Promise<void> {
  const memberGroupId = env.readModel.state?.memberGroupId ?? null;
  const adminGroupIds = new Set(
    env.readModel.groups
      .filter((g) => g.isBuiltin && g.groupId !== memberGroupId)
      .map((g) => g.groupId),
  );
  const userIds = new Set<string>([env.userId]);
  for (const member of env.readModel.groupMembers) {
    if (adminGroupIds.has(member.groupId)) {
      userIds.add(member.userId);
    }
  }
  await resolveTargetsForUsers(env, [...userIds]);
}

async function resolveRemainingDirectoryTargetsBestEffort(
  env: OrgMutationEnv,
): Promise<void> {
  for (const user of env.readModel.directoryUsers) {
    if (env.targetCache.has(user.userId)) continue;
    await resolveEngineUserEncryptionTarget({
      apiBaseUrl: env.apiBaseUrl,
      cache: env.targetCache,
      client: env.client,
      expectedSigningKeyFingerprint: user.signingKeyFingerprint,
      useCachedPin: true,
      userId: user.userId,
    }).catch(() => null);
  }
}

export async function loadOrgAndAdminsBundles(
  env: OrgMutationEnv,
): Promise<LoadedOrgAndAdminsBundles> {
  await resolveAdminTargetsForEnv(env);
  let signers = await collectSignersForEnv(env);
  const loadOrg = () =>
    loadEnginePrincipalPolicyBundle({
      client: env.client,
      organizationId: env.organizationId,
      principalId: env.organizationId,
      principalType: "organization",
      signers,
    });
  let orgBundle: PrincipalPolicyBundleResponse;
  try {
    orgBundle = await loadOrg();
  } catch (error: unknown) {
    if (!isMissingSignerKeyError(error)) throw error;
    await resolveRemainingDirectoryTargetsBestEffort(env);
    signers = await collectSignersForEnv(env);
    orgBundle = await loadOrg();
  }
  const descriptor = parseEngineOrgAuthorityDescriptor(
    orgBundle.currentPayload.ciphertext,
  );
  const adminHead = descriptor.groupHeads.find(
    (h) => h.principalId === descriptor.adminGroupId,
  );
  const { bundle: adminsBundle, externalAuthority: adminsExternalAuthority } =
    await loadEnginePrincipalPolicyHistory({
      client: env.client,
      organizationId: env.organizationId,
      ...(adminHead ? { pinnedStateHash: adminHead.stateHash } : {}),
      principalId: descriptor.adminGroupId,
      principalType: "group",
      signers,
    });
  return {
    adminsBundle,
    adminsExternalAuthority,
    descriptor,
    orgBundle,
    signers,
  };
}

type OrgPolicyScope = Pick<OrgMutationEnv, "client" | "organizationId">;

export async function loadDescriptorGroupBundle(input: {
  readonly adminsExternalAuthority:
    | Readonly<Record<string, unknown>>
    | undefined;
  readonly env: OrgPolicyScope;
  readonly pinnedStateHash?: string | undefined;
  readonly principalId: string;
  readonly signers: ReadonlyArray<EngineRemotePolicyHistorySignerInput>;
}): Promise<PrincipalPolicyBundleResponse> {
  return loadEnginePrincipalPolicyBundle({
    client: input.env.client,
    ...(input.adminsExternalAuthority
      ? { externalAuthority: input.adminsExternalAuthority }
      : {}),
    organizationId: input.env.organizationId,
    ...(input.pinnedStateHash
      ? { pinnedStateHash: input.pinnedStateHash }
      : {}),
    principalId: input.principalId,
    principalType: "group",
    signers: input.signers,
  });
}

export async function loadGroupPolicyBundle(
  env: OrgMutationEnv,
  orgContext: Pick<
    LoadedOrgAndAdminsBundles,
    "adminsBundle" | "adminsExternalAuthority" | "descriptor" | "signers"
  >,
  groupId: string,
): Promise<PrincipalPolicyBundleResponse> {
  if (groupId === orgContext.descriptor.adminGroupId) {
    return orgContext.adminsBundle;
  }
  const head = orgContext.descriptor.groupHeads.find(
    (h) => h.principalId === groupId,
  );
  return loadDescriptorGroupBundle({
    adminsExternalAuthority: orgContext.adminsExternalAuthority,
    env,
    ...(head ? { pinnedStateHash: head.stateHash } : {}),
    principalId: groupId,
    signers: orgContext.signers,
  });
}

/** Verifies and caches the policy of each group not in `loadedGroupIds`. */
export async function loadRemainingGroupPolicies(
  env: OrgPolicyScope,
  orgContext: Pick<
    LoadedOrgAndAdminsBundles,
    "adminsExternalAuthority" | "descriptor" | "signers"
  >,
  loadedGroupIds: ReadonlyArray<string>,
): Promise<void> {
  for (const head of orgContext.descriptor.groupHeads) {
    if (loadedGroupIds.includes(head.principalId)) continue;
    await loadDescriptorGroupBundle({
      adminsExternalAuthority: orgContext.adminsExternalAuthority,
      env,
      pinnedStateHash: head.stateHash,
      principalId: head.principalId,
      signers: orgContext.signers,
    });
  }
}

export async function verifyExpectedGroupName(
  env: OrgMutationEnv,
  bundle: PrincipalPolicyBundleResponse,
  expectedGroupName: string,
): Promise<void> {
  let keyring: EngineOrgMetadataKeyring | null = null;
  if (expectedGroupName !== "Admins" && expectedGroupName !== "Members") {
    keyring = await loadEngineOrgMetadataKeyring({
      callerKeys: env.callerKeys,
      client: env.client,
      organizationId: env.organizationId,
    });
  }
  const signedName = await decryptEngineSignedGroupName(
    bundle,
    env.organizationId,
    keyring,
  );
  if (
    canonicalGroupNameKey(signedName) !==
    canonicalGroupNameKey(expectedGroupName)
  ) {
    throw new Error("Signed group name does not match expected group name");
  }
}

export function cacheCustomGroupNameIfCustom(
  env: OrgMutationEnv,
  descriptor: EngineOrgAuthorityDescriptor,
  groupId: string,
  stateHash: string,
  groupName: string,
): void {
  if (
    groupId !== descriptor.adminGroupId &&
    groupId !== descriptor.memberGroupId
  ) {
    cacheEngineCustomGroupName(
      env.client,
      groupId,
      stateHash,
      groupName.trim(),
    );
  }
}
