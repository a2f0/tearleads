import type {
  EngineOrgReadModelResult,
  EnginePolicyJournalScope,
  EngineRemotePolicyHistorySignerInput,
} from "@tearleads/core/engine-wasm";
import { toFingerprint } from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import {
  type PrincipalPolicyBundleResponse,
  PrincipalPolicyBundleResponseSchema,
} from "@tearleads/validators/response";
import type { ContainerContentsStoreRuntime } from "../../client";
import type { EngineClient } from "../../engine";
import {
  type ExplicitSyncInstallCredentialsPayload,
  resolveCanonicalApiOrigin,
} from "../engineLiveSyncCredentials";
import {
  isPlainRecord,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import { cacheEngineCustomGroupName } from "./engineGroupNameHydration";
import { mapRematUserTargets } from "./engineOrgContainerRemat";
import { submitEngineGroupCommit } from "./engineOrgGroupCommit";
import { buildEnginePolicyJournalScope } from "./engineOrgMutationEnv";
import { loadRemainingGroupPolicies } from "./engineOrgPolicyLoading";
import {
  type EngineOrgAuthorityDescriptor,
  type EngineResolvedUserTarget,
  loadEnginePrincipalPolicyBundle,
  loadEnginePrincipalPolicyHistory,
  parseEngineOrgAuthorityDescriptor,
  resolveEngineUserEncryptionTarget,
} from "./enginePolicyResolution";

interface CommitEngineGroupContainerGrantInput {
  readonly accessLevel: "admin" | "read" | "write";
  readonly adminsHistory?: Readonly<Record<string, unknown>> | undefined;
  readonly apiBaseUrl?: string | undefined;
  readonly callerUserId: string;
  readonly client: EngineClient;
  readonly containerId: string;
  readonly credentials: ExplicitSyncInstallCredentialsPayload;
  readonly expectedGroupName?: string | undefined;
  readonly groupBundle: PrincipalPolicyBundleResponse;
  readonly groupId: string;
  readonly organizationId: string;
  readonly readModel: EngineOrgReadModelResult;
  readonly rootSigningKeyFingerprint: string;
  readonly runtime: Pick<ContainerContentsStoreRuntime, "auth" | "crypto">;
  readonly signerPublicKeys: ReadonlyArray<{
    readonly deviceId: string;
    readonly keyFingerprint: string;
    readonly publicKeyBase64: string;
    readonly userId: string;
  }>;
  readonly signers: ReadonlyArray<EngineRemotePolicyHistorySignerInput>;
}

async function loadAdminsBundleAndAuthority(
  input: CommitEngineGroupContainerGrantInput,
  descriptor: EngineOrgAuthorityDescriptor,
): Promise<{
  readonly adminsBundle: PrincipalPolicyBundleResponse;
  readonly adminsExternalAuthority:
    | Readonly<Record<string, unknown>>
    | undefined;
}> {
  if (input.groupId === descriptor.adminGroupId) {
    const rawAdminsAuth = input.adminsHistory
      ? readRecordField(input.adminsHistory, "externalAuthority")
      : undefined;
    return {
      adminsBundle: input.groupBundle,
      adminsExternalAuthority: isPlainRecord(rawAdminsAuth)
        ? rawAdminsAuth
        : undefined,
    };
  }
  const rawAdminsBundle = input.adminsHistory
    ? readRecordField(input.adminsHistory, "currentBundle")
    : undefined;
  const rawAdminsAuth = input.adminsHistory
    ? readRecordField(input.adminsHistory, "externalAuthority")
    : undefined;
  if (isPlainRecord(rawAdminsBundle) && isPlainRecord(rawAdminsAuth)) {
    return {
      adminsBundle: PrincipalPolicyBundleResponseSchema.parse({
        ...rawAdminsBundle,
        previousStates: [],
      }),
      adminsExternalAuthority: rawAdminsAuth,
    };
  }
  const adminsHeadRef = descriptor.groupHeads.find(
    (h) => h.principalId === descriptor.adminGroupId,
  );
  const adminsHist = await loadEnginePrincipalPolicyHistory({
    client: input.client,
    organizationId: input.organizationId,
    ...(adminsHeadRef ? { pinnedStateHash: adminsHeadRef.stateHash } : {}),
    principalId: descriptor.adminGroupId,
    principalType: "group",
    signers: input.signers,
  });
  return {
    adminsBundle: adminsHist.bundle,
    adminsExternalAuthority: adminsHist.externalAuthority,
  };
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
  const { adminsBundle, adminsExternalAuthority } =
    await loadAdminsBundleAndAuthority(input, descriptor);
  const targets = await resolveGrantCommitUserTargets(input, adminsBundle);
  await loadRemainingGroupPolicies(
    input,
    { adminsExternalAuthority, descriptor, signers: input.signers },
    [input.groupId, descriptor.adminGroupId],
  );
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
  const scope = buildEnginePolicyJournalScope({
    artifactSigner: input.runtime.crypto.artifactSigner,
    identityTrustDomain,
    organizationId: input.organizationId,
    signingFingerprint: await toFingerprint(
      base64ToBytes(input.credentials.author.signerPublicKeyBase64),
    ),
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
