import type { EngineRemoteGroupCommitRematInput } from "@tearleads/core/engine-wasm";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import {
  type OrgMutationEnv,
  resolveTargetsForUsers,
} from "./engineOrgMutationEnv";
import {
  type buildEngineRotatedGroupPolicy,
  buildRematGroupPolicyRef,
  unwrapGroupSecretKeysByEpochId,
} from "./engineOrgPolicyBuilders";
import { loadDescriptorGroupBundle } from "./engineOrgPolicyLoading";
import type {
  EngineCollectedPolicySigner,
  EngineOrgAuthorityDescriptor,
  EngineResolvedUserTarget,
} from "./enginePolicyResolution";

interface RematGroupBundleEntry {
  readonly bundle: PrincipalPolicyBundleResponse;
  readonly nextRequest?:
    | Awaited<ReturnType<typeof buildEngineRotatedGroupPolicy>>
    | undefined;
}

export function buildSignerPublicKeysForRemat(
  env: OrgMutationEnv,
  policySigners?: ReadonlyArray<EngineCollectedPolicySigner> | undefined,
): NonNullable<EngineRemoteGroupCommitRematInput["signerPublicKeys"]> {
  const seen = new Set<string>();
  const out: Array<{
    readonly deviceId: string;
    readonly keyFingerprint: string;
    readonly publicKeyBase64: string;
    readonly userId: string;
  }> = [];
  const push = (
    userId: string,
    deviceId: string,
    keyFingerprint: string,
    publicKeyBase64: string,
  ) => {
    const key = `${userId}:${deviceId}:${keyFingerprint}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ deviceId, keyFingerprint, publicKeyBase64, userId });
  };
  push(
    env.userId,
    env.credentials.author.signerDeviceId ?? "root",
    env.signer.signingFingerprint,
    env.credentials.author.signerPublicKeyBase64,
  );
  if (env.rootSigningPublicKeyBase64) {
    push(
      env.userId,
      "root",
      env.rootSigningFingerprint,
      env.rootSigningPublicKeyBase64,
    );
    push(
      env.userId,
      `signing-key:${env.rootSigningFingerprint}`,
      env.rootSigningFingerprint,
      env.rootSigningPublicKeyBase64,
    );
  }
  for (const target of env.targetCache.values()) {
    push(
      target.userId,
      "root",
      target.signingKeyFingerprint,
      target.signingPublicKeyBase64,
    );
    push(
      target.userId,
      `signing-key:${target.signingKeyFingerprint}`,
      target.signingKeyFingerprint,
      target.signingPublicKeyBase64,
    );
    for (const dev of target.deviceSigners) {
      push(
        target.userId,
        dev.deviceId,
        dev.signingKeyFingerprint,
        dev.signingPublicKeyBase64,
      );
    }
  }
  for (const signer of policySigners ?? []) {
    if (!signer.signingKeyFingerprint || !signer.signingPublicKeyBase64) {
      continue;
    }
    const deviceId = signer.deviceId ?? "root";
    push(
      signer.userId,
      deviceId,
      signer.signingKeyFingerprint,
      signer.signingPublicKeyBase64,
    );
    if (deviceId === "root") {
      push(
        signer.userId,
        `signing-key:${signer.signingKeyFingerprint}`,
        signer.signingKeyFingerprint,
        signer.signingPublicKeyBase64,
      );
    }
  }
  return out;
}

export function mapRematUserTargets(
  targets: Iterable<EngineResolvedUserTarget>,
): NonNullable<EngineRemoteGroupCommitRematInput["userTargets"]> {
  return Array.from(targets, (target) => ({
    keyFingerprint: target.keyFingerprint,
    publicKeyBase64: target.publicKeyBase64,
    userDeviceStateHash: target.userDeviceStateHash,
    userId: target.userId,
    userKeyEpoch: target.userKeyEpoch,
  }));
}

export function mergeCallerGroupSecretKeys(
  env: OrgMutationEnv,
  groupSecretKeysByEpochId: Readonly<Record<string, string>>,
): NonNullable<EngineRemoteGroupCommitRematInput["callerKeys"]> {
  return {
    ...env.callerKeys,
    ...(Object.keys(groupSecretKeysByEpochId).length > 0
      ? {
          groupSecretKeysByEpochId: {
            ...env.callerKeys.groupSecretKeysByEpochId,
            ...groupSecretKeysByEpochId,
          },
        }
      : {}),
  };
}

function mapRematGrants(
  grants: PrincipalPolicyBundleResponse["currentGrants"],
): NonNullable<EngineRemoteGroupCommitRematInput["groupGrants"]> {
  return grants.map((grant) => ({
    accessLevel: grant.accessLevel,
    containerId: grant.containerId,
  }));
}

async function loadAllDescriptorGroupBundles(input: {
  readonly adminsExternalAuthority:
    | Readonly<Record<string, unknown>>
    | undefined;
  readonly descriptor: EngineOrgAuthorityDescriptor;
  readonly env: OrgMutationEnv;
  readonly groupBundles: ReadonlyArray<RematGroupBundleEntry>;
  readonly signers: ReadonlyArray<EngineCollectedPolicySigner>;
}): Promise<RematGroupBundleEntry[]> {
  const loadedGroupIds = new Set(
    input.groupBundles.map((item) => item.bundle.currentState.principalId),
  );
  const allGroupBundles = [...input.groupBundles];
  for (const head of input.descriptor.groupHeads) {
    if (loadedGroupIds.has(head.principalId)) continue;
    const bundle = await loadDescriptorGroupBundle({
      adminsExternalAuthority: input.adminsExternalAuthority,
      env: input.env,
      pinnedStateHash: head.stateHash,
      principalId: head.principalId,
      signers: input.signers,
    });
    allGroupBundles.push({ bundle });
    loadedGroupIds.add(head.principalId);
  }
  return allGroupBundles;
}

async function resolveUncachedGrantUserTargets(
  env: OrgMutationEnv,
): Promise<void> {
  const readModelRes = await env.client.dispatch({
    method: "getOrgReadModel",
    organizationId: env.organizationId,
    requesterUserId: env.userId,
  });
  if (readModelRes.kind !== "orgReadModel" || !readModelRes.readModel) {
    return;
  }
  const extraUserIds = new Set<string>();
  for (const grant of readModelRes.readModel.grants) {
    if (grant.subjectType === "user" && !env.targetCache.has(grant.subjectId)) {
      extraUserIds.add(grant.subjectId);
    }
  }
  if (extraUserIds.size > 0) {
    await resolveTargetsForUsers(env, Array.from(extraUserIds));
  }
}

async function buildOptionalRematFields(input: {
  readonly memberGrants?:
    | PrincipalPolicyBundleResponse["currentGrants"]
    | undefined;
  readonly memberGroupId?: string | undefined;
  readonly memberKeyRotated?: boolean | undefined;
  readonly preCommitGroupBundle?: PrincipalPolicyBundleResponse | undefined;
  readonly retirementPin?:
    | EngineRemoteGroupCommitRematInput["retirementPin"]
    | undefined;
  readonly revokedContainerId?: string | undefined;
}): Promise<
  Pick<
    EngineRemoteGroupCommitRematInput,
    | "memberGrants"
    | "memberGroupId"
    | "memberKeyRotated"
    | "preCommitGroupPolicy"
    | "retirementPin"
    | "revokedContainerId"
  >
> {
  return {
    ...(input.memberGrants && input.memberGrants.length > 0
      ? { memberGrants: mapRematGrants(input.memberGrants) }
      : {}),
    ...(input.memberGroupId ? { memberGroupId: input.memberGroupId } : {}),
    ...(input.memberKeyRotated !== undefined
      ? { memberKeyRotated: input.memberKeyRotated }
      : {}),
    ...(input.preCommitGroupBundle
      ? {
          preCommitGroupPolicy: await buildRematGroupPolicyRef(
            input.preCommitGroupBundle,
          ),
        }
      : {}),
    ...(input.retirementPin ? { retirementPin: input.retirementPin } : {}),
    ...(input.revokedContainerId
      ? { revokedContainerId: input.revokedContainerId }
      : {}),
  };
}

export async function buildContainerRematBundle(input: {
  readonly adminsExternalAuthority?:
    | Readonly<Record<string, unknown>>
    | undefined;
  readonly descriptor: EngineOrgAuthorityDescriptor;
  readonly env: OrgMutationEnv;
  readonly groupBundles: ReadonlyArray<RematGroupBundleEntry>;
  readonly groupGrants: PrincipalPolicyBundleResponse["currentGrants"];
  readonly groupKeyRotated: boolean;
  readonly memberGrants?:
    | PrincipalPolicyBundleResponse["currentGrants"]
    | undefined;
  readonly memberGroupId?: string | undefined;
  readonly memberKeyRotated?: boolean | undefined;
  readonly preCommitGroupBundle?: PrincipalPolicyBundleResponse | undefined;
  readonly retirementPin?:
    | EngineRemoteGroupCommitRematInput["retirementPin"]
    | undefined;
  readonly revokedContainerId?: string | undefined;
  readonly signers: ReadonlyArray<EngineCollectedPolicySigner>;
}): Promise<EngineRemoteGroupCommitRematInput | undefined> {
  const allGrants = [...input.groupGrants, ...(input.memberGrants ?? [])];
  if (allGrants.length === 0) return undefined;
  const allGroupBundles = await loadAllDescriptorGroupBundles({
    adminsExternalAuthority: input.adminsExternalAuthority,
    descriptor: input.descriptor,
    env: input.env,
    groupBundles: input.groupBundles,
    signers: input.signers,
  });
  await resolveUncachedGrantUserTargets(input.env);
  const groupPolicies = await Promise.all(
    allGroupBundles.map((item) =>
      buildRematGroupPolicyRef(item.bundle, item.nextRequest),
    ),
  );
  const groupSecretKeysByEpochId = await unwrapGroupSecretKeysByEpochId(
    allGroupBundles.map((item) => item.bundle),
    input.env.unwrapSecretKeys,
  );
  return {
    author: input.env.credentials.author,
    callerKeys: mergeCallerGroupSecretKeys(input.env, groupSecretKeysByEpochId),
    groupGrants: mapRematGrants(input.groupGrants),
    groupKeyRotated: input.groupKeyRotated,
    groupPolicies,
    ...(await buildOptionalRematFields(input)),
    signerPublicKeys: buildSignerPublicKeysForRemat(input.env, input.signers),
    userTargets: mapRematUserTargets(input.env.targetCache.values()),
  };
}
