import type {
  EngineOrgReadModelResult,
  EnginePolicyJournalScope,
  EngineRemotePolicyHistorySignerInput,
} from "@tearleads/core/engine-wasm";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import type { EngineClient } from "../../engine";
import {
  resolveCanonicalApiOrigin,
  type SyncInstallCredentialsPayload,
} from "../engineLiveSyncCredentials";
import { runEngineRemoteOrgWorkflow } from "../engineRemoteWorkflow";
import { cacheEngineCustomGroupName } from "./engineGroupNameHydration";
import { mapRematUserTargets } from "./engineOrgContainerRemat";
import { submitEngineGroupCommit } from "./engineOrgGroupCommit";
import { settleSavedGroupChange } from "./engineOrgMutationEnv";
import { loadRemainingGroupPolicies } from "./engineOrgPolicyLoading";
import { type EngineOrgSigner, policyJournalScopeOf } from "./engineOrgSigner";
import {
  type EngineOrgAuthorityDescriptor,
  type EngineResolvedUserTarget,
  loadEnginePrincipalPolicyBundle,
  parseEngineOrgAuthorityDescriptor,
  resolveEngineUserEncryptionTarget,
} from "./enginePolicyResolution";

interface CommitEngineGroupContainerGrantInput {
  readonly accessLevel: "admin" | "read" | "write";
  readonly apiBaseUrl?: string | undefined;
  readonly callerUserId: string;
  readonly client: EngineClient;
  readonly containerId: string;
  readonly credentials: SyncInstallCredentialsPayload;
  readonly expectedGroupName?: string | undefined;
  readonly groupBundle: PrincipalPolicyBundleResponse;
  readonly groupId: string;
  readonly organizationId: string;
  readonly readModel: EngineOrgReadModelResult;
  readonly rootSigningKeyFingerprint: string;
  readonly signer: EngineOrgSigner;
  readonly signerPublicKeys: ReadonlyArray<{
    readonly deviceId: string;
    readonly keyFingerprint: string;
    readonly publicKeyBase64: string;
    readonly userId: string;
  }>;
  readonly signers: ReadonlyArray<EngineRemotePolicyHistorySignerInput>;
}

async function loadAdminsBundle(
  input: CommitEngineGroupContainerGrantInput,
  descriptor: EngineOrgAuthorityDescriptor,
  settledAnother: boolean,
): Promise<PrincipalPolicyBundleResponse> {
  if (input.groupId === descriptor.adminGroupId && !settledAnother) {
    return input.groupBundle;
  }
  const adminsHeadRef = descriptor.groupHeads.find(
    (h) => h.principalId === descriptor.adminGroupId,
  );
  return loadEnginePrincipalPolicyBundle({
    client: input.client,
    organizationId: input.organizationId,
    ...(adminsHeadRef ? { pinnedStateHash: adminsHeadRef.stateHash } : {}),
    principalId: descriptor.adminGroupId,
    principalType: "group",
    signers: input.signers,
  });
}

async function resolveGrantCommitUserTargets(
  input: CommitEngineGroupContainerGrantInput,
  adminsBundle: PrincipalPolicyBundleResponse,
): Promise<ReadonlyArray<EngineResolvedUserTarget>> {
  const expectedByUser = new Map<string, string>();
  for (const u of input.readModel.directoryUsers) {
    if (u.signingKeyFingerprint) {
      expectedByUser.set(u.userId, u.signingKeyFingerprint);
    }
  }
  expectedByUser.set(input.callerUserId, input.rootSigningKeyFingerprint);

  const userIdsToResolve = new Set<string>([
    input.callerUserId,
    ...adminsBundle.currentProjection.map((m) => m.userId),
  ]);
  for (const grant of input.readModel.grants) {
    if (grant.subjectType === "user") {
      userIdsToResolve.add(grant.subjectId);
    }
  }
  const targets: EngineResolvedUserTarget[] = [];
  for (const uid of userIdsToResolve) {
    const resolved = await resolveEngineUserEncryptionTarget({
      client: input.client,
      expectedSigningKeyFingerprint: expectedByUser.get(uid) ?? null,
      organizationId: input.organizationId,
      useCachedPin: true,
      userId: uid,
    });
    if (resolved) targets.push(resolved);
  }
  return targets;
}

/** The keys that may have signed what the rewritten containers build on. */
function buildGrantCommitSigners(
  input: CommitEngineGroupContainerGrantInput,
  targets: ReadonlyArray<EngineResolvedUserTarget>,
) {
  return [
    ...input.signerPublicKeys,
    ...targets.flatMap((t) => [
      {
        deviceId: "root",
        keyFingerprint: t.signingKeyFingerprint,
        publicKeyBase64: t.signingPublicKeyBase64,
        userId: t.userId,
      },
      ...t.deviceSigners.map((d) => ({
        deviceId: d.deviceId,
        keyFingerprint: d.signingKeyFingerprint,
        publicKeyBase64: d.signingPublicKeyBase64,
        userId: t.userId,
      })),
    ]),
  ];
}

async function submitGroupContainerGrant(
  input: CommitEngineGroupContainerGrantInput,
  scope: EnginePolicyJournalScope,
) {
  const settledAnother = await settleSavedGroupChange(
    input.client,
    { scope, signingPublicKeyBase64: input.signer.publicKeyBase64 },
    async () => input.signers,
  );
  const orgBundle = await loadEnginePrincipalPolicyBundle({
    client: input.client,
    organizationId: input.organizationId,
    principalId: input.organizationId,
    principalType: "organization",
    signers: input.signers,
  });
  const descriptor = parseEngineOrgAuthorityDescriptor(
    orgBundle.currentPayload.ciphertext,
  );
  const adminsBundle = await loadAdminsBundle(
    input,
    descriptor,
    settledAnother,
  );
  // These say who the people are whom a folder is shared with.
  await loadRemainingGroupPolicies(
    input,
    { descriptor, signers: input.signers },
    settledAnother
      ? [descriptor.adminGroupId]
      : [input.groupId, descriptor.adminGroupId],
  );
  const targets = await resolveGrantCommitUserTargets(input, adminsBundle);
  const readModelCursor =
    input.readModel.state?.cursor ?? input.readModel.appliedCursor ?? undefined;
  return submitEngineGroupCommit(
    input.client,
    {
      accessLevel: input.accessLevel,
      author: input.credentials.author,
      ...(input.credentials.callerKeys
        ? { callerKeys: input.credentials.callerKeys }
        : {}),
      containerId: input.containerId,
      groupId: input.groupId,
      operation: "setGrant",
      organizationStateHash: orgBundle.currentState.stateHash,
      ...(readModelCursor ? { readModelCursor } : {}),
      scope,
      signerPublicKeys: buildGrantCommitSigners(input, targets),
      userTargets: mapRematUserTargets(targets),
    },
    "Container group grant commit failed",
  );
}

export async function commitEngineGroupContainerGrant(
  input: CommitEngineGroupContainerGrantInput,
): Promise<boolean> {
  const identityTrustDomain = input.apiBaseUrl
    ? resolveCanonicalApiOrigin(input.apiBaseUrl)
    : null;
  if (!identityTrustDomain) return false;
  const scope = policyJournalScopeOf(input.signer, {
    identityTrustDomain,
    organizationId: input.organizationId,
    userId: input.callerUserId,
  });
  const { groupHead, readModelApplied } = await submitGroupContainerGrant(
    input,
    scope,
  );
  if (input.expectedGroupName && groupHead) {
    cacheEngineCustomGroupName(
      input.client,
      input.groupId,
      groupHead.stateHash,
      input.expectedGroupName,
    );
  }
  if (!readModelApplied) {
    await runEngineRemoteOrgWorkflow(input.client, {
      operation: "syncReadModel",
      organizationId: input.organizationId,
      requesterUserId: input.callerUserId,
    }).catch(() => undefined);
  }
  return true;
}
