import type { EngineRemoteContainerMutationBaseInput } from "@tearleads/core/engine-wasm";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import {
  type OrgMutationEnv,
  resolveTargetsForUsers,
} from "./engineOrgMutationEnv";
import {
  type EngineCollectedPolicySigner,
  type EngineResolvedUserTarget,
  getEngineBundleHistoricalHeads,
} from "./enginePolicyResolution";

export function buildSignerPublicKeysForRemat(
  env: OrgMutationEnv,
  policySigners?: ReadonlyArray<EngineCollectedPolicySigner> | undefined,
): NonNullable<EngineRemoteContainerMutationBaseInput["signerPublicKeys"]> {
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
    env.journalScope.signingFingerprint,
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
): NonNullable<EngineRemoteContainerMutationBaseInput["userTargets"]> {
  return Array.from(targets, (target) => ({
    keyFingerprint: target.keyFingerprint,
    publicKeyBase64: target.publicKeyBase64,
    userDeviceStateHash: target.userDeviceStateHash,
    userId: target.userId,
    userKeyEpoch: target.userKeyEpoch,
  }));
}

/** The users who hold a grant themselves, whom no group policy names. */
export async function resolveUncachedGrantUserTargets(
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

export function buildRematGroupPolicyRef(
  bundle: PrincipalPolicyBundleResponse,
): NonNullable<
  EngineRemoteContainerMutationBaseInput["groupPolicies"]
>[number] {
  const state = bundle.currentState;
  const historicalHeads = getEngineBundleHistoricalHeads(bundle).filter(
    (head) => head.stateHash !== state.stateHash,
  );
  return {
    encapsulationPublicKeyBase64: state.encapsulationPublicKey,
    ...(historicalHeads.length > 0 ? { historicalHeads } : {}),
    keyEpoch: state.keyEpoch,
    keyFingerprint: state.keyFingerprint,
    memberUserIds: bundle.currentProjection.map((m) => m.userId),
    principalId: state.principalId,
    stateHash: state.stateHash,
    version: state.version,
  };
}
