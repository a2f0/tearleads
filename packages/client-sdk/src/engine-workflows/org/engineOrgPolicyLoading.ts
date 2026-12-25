import type { EngineRemotePolicyHistorySignerInput } from "@tearleads/core/engine-wasm";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import type { OrgMutationEnv } from "./engineOrgMutationEnv";
import { callerDeviceSignerOf } from "./engineOrgSigner";
import {
  collectEnginePolicySigners,
  type EngineOrgAuthorityDescriptor,
  loadEnginePrincipalPolicyBundle,
  parseEngineOrgAuthorityDescriptor,
} from "./enginePolicyResolution";

export interface LoadedOrgAndAdminsBundles {
  readonly adminsBundle: PrincipalPolicyBundleResponse;
  readonly descriptor: EngineOrgAuthorityDescriptor;
  readonly orgBundle: PrincipalPolicyBundleResponse;
  readonly signers: ReadonlyArray<EngineRemotePolicyHistorySignerInput>;
}

async function collectSignersForEnv(
  env: OrgMutationEnv,
): Promise<ReadonlyArray<EngineRemotePolicyHistorySignerInput>> {
  return collectEnginePolicySigners({
    apiBaseUrl: env.apiBaseUrl,
    callerDeviceSigner: callerDeviceSignerOf(env.signer, env.userId),
    callerRootSigner: {
      signingKeyFingerprint: env.rootSigningFingerprint,
      signingPublicKeyBase64: env.rootSigningPublicKeyBase64,
      userId: env.userId,
    },
    client: env.client,
    resolvedTargets: env.targetCache,
  });
}

export async function loadOrgAndAdminsBundles(
  env: OrgMutationEnv,
): Promise<LoadedOrgAndAdminsBundles> {
  const signers = await collectSignersForEnv(env);
  const orgBundle = await loadEnginePrincipalPolicyBundle({
    client: env.client,
    organizationId: env.organizationId,
    principalId: env.organizationId,
    principalType: "organization",
    signers,
  });
  const descriptor = parseEngineOrgAuthorityDescriptor(
    orgBundle.currentPayload.ciphertext,
  );
  const adminHead = descriptor.groupHeads.find(
    (h) => h.principalId === descriptor.adminGroupId,
  );
  const adminsBundle = await loadEnginePrincipalPolicyBundle({
    client: env.client,
    organizationId: env.organizationId,
    ...(adminHead ? { pinnedStateHash: adminHead.stateHash } : {}),
    principalId: descriptor.adminGroupId,
    principalType: "group",
    signers,
  });
  return { adminsBundle, descriptor, orgBundle, signers };
}

type OrgPolicyScope = Pick<OrgMutationEnv, "client" | "organizationId">;

export async function loadDescriptorGroupBundle(input: {
  readonly env: OrgPolicyScope;
  readonly pinnedStateHash?: string | undefined;
  readonly principalId: string;
  readonly signers: ReadonlyArray<EngineRemotePolicyHistorySignerInput>;
}): Promise<PrincipalPolicyBundleResponse> {
  return loadEnginePrincipalPolicyBundle({
    client: input.env.client,
    organizationId: input.env.organizationId,
    ...(input.pinnedStateHash
      ? { pinnedStateHash: input.pinnedStateHash }
      : {}),
    principalId: input.principalId,
    principalType: "group",
    signers: input.signers,
  });
}

/** Verifies and caches the policy of each group not in `loadedGroupIds`. */
export async function loadRemainingGroupPolicies(
  env: OrgPolicyScope,
  orgContext: Pick<LoadedOrgAndAdminsBundles, "descriptor" | "signers">,
  loadedGroupIds: ReadonlyArray<string>,
): Promise<void> {
  for (const head of orgContext.descriptor.groupHeads) {
    if (loadedGroupIds.includes(head.principalId)) continue;
    await loadDescriptorGroupBundle({
      env,
      pinnedStateHash: head.stateHash,
      principalId: head.principalId,
      signers: orgContext.signers,
    });
  }
}
