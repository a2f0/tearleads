import type {
  EngineOrgReadModelResult,
  EngineRemoteGroupCommitRematInput,
  EngineRemotePolicyHistorySignerInput,
} from "@tearleads/core/engine-wasm";
import { parseArtifactSigner, toFingerprint } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  type PrincipalPolicyBundleResponse,
  PrincipalPolicyBundleResponseSchema,
} from "@tearleads/validators/response";
import type { EngineClient } from "../../engine";
import type { ContainerContentsStoreRuntime } from "../../stores/container-contents";
import {
  type ExplicitSyncInstallCredentialsPayload,
  resolveCanonicalApiOrigin,
  resolveEncryptionSecretKeys,
  resolveSignerMaterial,
} from "../engineLiveSyncCredentials";
import {
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import { cacheEngineCustomGroupName } from "./engineGroupNameHydration";
import {
  type EngineOrgAuthorityDescriptor,
  type EngineResolvedUserTarget,
  loadEnginePrincipalPolicyBundle,
  loadEnginePrincipalPolicyHistory,
  parseEngineOrgAuthorityDescriptor,
  resolveEngineUserEncryptionTarget,
} from "./enginePolicyResolution";
import {
  buildEngineOrgDirectorySuccessor,
  buildEngineSetGroupGrantPolicy,
  buildRematGroupPolicyRef,
  type EngineGroupHead,
  type EnginePolicySigner,
  policyHeadFromBundle,
  policyHeadFromRequest,
  replaceDescriptorGroupHead,
  unwrapGroupSecretKeysByEpochId,
} from "./enginePrincipalPolicySigning";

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

async function createPolicyCommitSigner(
  runtime: Pick<ContainerContentsStoreRuntime, "auth" | "crypto">,
  callerUserId: string,
  rootSigningKeyFingerprint: string,
) {
  const liveSigner = resolveSignerMaterial(
    runtime.crypto,
    rootSigningKeyFingerprint,
  );
  if (!liveSigner) return null;
  const signerFingerprint = await toFingerprint(liveSigner.publicKey);
  const artifactSigner = runtime.crypto.artifactSigner;
  const parsedArtifactSigner = artifactSigner
    ? parseArtifactSigner(artifactSigner.deviceName)
    : null;
  const deviceSigner =
    artifactSigner && parsedArtifactSigner?.kind === "device"
      ? {
          deviceId: parsedArtifactSigner.deviceId,
          fingerprint: artifactSigner.fingerprint,
        }
      : null;
  const signer: EnginePolicySigner = {
    deviceId:
      artifactSigner && parsedArtifactSigner?.kind === "device"
        ? artifactSigner.deviceName
        : "root",
    signingFingerprint: signerFingerprint,
    signingPrivateKey: liveSigner.secretKey,
    signingPublicKey: liveSigner.publicKey,
    userId: callerUserId,
  };
  return { deviceSigner, liveSigner, signer };
}

type PolicyCommitSignerContext = NonNullable<
  Awaited<ReturnType<typeof createPolicyCommitSigner>>
>;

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
): Promise<{
  readonly adminTargets: EngineResolvedUserTarget[];
  readonly targetCache: Map<string, EngineResolvedUserTarget>;
}> {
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
  const targetCache = new Map<string, EngineResolvedUserTarget>();
  for (const uid of userIdsToResolve) {
    const resolved = await resolveEngineUserEncryptionTarget({
      client: input.client,
      expectedSigningKeyFingerprint: expectedByUser.get(uid) ?? null,
      useCachedPin: true,
      userId: uid,
    });
    if (resolved) targetCache.set(uid, resolved);
  }
  const adminTargets = adminsBundle.currentProjection.map((m) => {
    const target = targetCache.get(m.userId);
    if (!target) throw new Error(`Missing admin target for ${m.userId}`);
    return target;
  });
  return { adminTargets, targetCache };
}

type GroupPolicySuccessorRequest = Awaited<
  ReturnType<typeof buildEngineSetGroupGrantPolicy>
>;

async function loadAllOrgGroupBundles(
  input: CommitEngineGroupContainerGrantInput,
  params: {
    readonly adminsBundle: PrincipalPolicyBundleResponse;
    readonly adminsExternalAuthority:
      | Readonly<Record<string, unknown>>
      | undefined;
    readonly descriptor: EngineOrgAuthorityDescriptor;
    readonly groupPolicy: GroupPolicySuccessorRequest;
  },
): Promise<
  Array<{
    readonly bundle: PrincipalPolicyBundleResponse;
    readonly nextRequest?: GroupPolicySuccessorRequest | undefined;
  }>
> {
  const isAdminsGroup = input.groupId === params.descriptor.adminGroupId;
  const allGroupBundles: Array<{
    readonly bundle: PrincipalPolicyBundleResponse;
    readonly nextRequest?: GroupPolicySuccessorRequest | undefined;
  }> = [
    { bundle: input.groupBundle, nextRequest: params.groupPolicy },
    ...(isAdminsGroup ? [] : [{ bundle: params.adminsBundle }]),
  ];
  const loadedGroupIds = new Set(
    allGroupBundles.map((item) => item.bundle.currentState.principalId),
  );
  for (const head of params.descriptor.groupHeads) {
    if (loadedGroupIds.has(head.principalId)) continue;
    const bundle = await loadEnginePrincipalPolicyBundle({
      client: input.client,
      ...(params.adminsExternalAuthority
        ? { externalAuthority: params.adminsExternalAuthority }
        : {}),
      organizationId: input.organizationId,
      pinnedStateHash: head.stateHash,
      principalId: head.principalId,
      principalType: "group",
      signers: input.signers,
    });
    allGroupBundles.push({ bundle });
    loadedGroupIds.add(head.principalId);
  }
  return allGroupBundles;
}

async function buildGrantRematerializeInput(
  input: CommitEngineGroupContainerGrantInput,
  params: {
    readonly allGroupBundles: ReadonlyArray<{
      readonly bundle: PrincipalPolicyBundleResponse;
      readonly nextRequest?: GroupPolicySuccessorRequest | undefined;
    }>;
    readonly nextGrants: ReadonlyArray<{
      readonly accessLevel: "admin" | "read" | "write";
      readonly containerId: string;
    }>;
    readonly targetCache: ReadonlyMap<string, EngineResolvedUserTarget>;
    readonly unwrapSecretKeys: ReadonlyArray<Uint8Array>;
  },
): Promise<EngineRemoteGroupCommitRematInput> {
  const { allGroupBundles, nextGrants, targetCache, unwrapSecretKeys } = params;
  const groupPolicies = await Promise.all(
    allGroupBundles.map((item) =>
      buildRematGroupPolicyRef(item.bundle, item.nextRequest),
    ),
  );
  const groupSecretKeysByEpochId = await unwrapGroupSecretKeysByEpochId(
    allGroupBundles.map((item) => item.bundle),
    unwrapSecretKeys,
  );
  for (const item of allGroupBundles) {
    if (!item.nextRequest) continue;
    const prevState = item.bundle.currentState;
    const prevKey =
      groupSecretKeysByEpochId[
        `group:${prevState.principalId}:${prevState.keyEpoch}:${prevState.stateHash}`
      ];
    if (!prevKey) continue;
    const nextHead = await policyHeadFromRequest(item.nextRequest);
    if (nextHead.keyEpoch === prevState.keyEpoch) {
      groupSecretKeysByEpochId[
        `group:${prevState.principalId}:${nextHead.keyEpoch}:${nextHead.stateHash}`
      ] = prevKey;
    }
  }
  const callerKeys: NonNullable<
    EngineRemoteGroupCommitRematInput["callerKeys"]
  > = {
    ...(input.credentials.callerKeys ?? {}),
    ...(Object.keys(groupSecretKeysByEpochId).length > 0
      ? {
          groupSecretKeysByEpochId: {
            ...input.credentials.callerKeys?.groupSecretKeysByEpochId,
            ...groupSecretKeysByEpochId,
          },
        }
      : {}),
  };
  const targets = Array.from(targetCache.values());
  const rematSigners = [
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
  return {
    author: input.credentials.author,
    callerKeys,
    groupGrants: [...nextGrants],
    groupKeyRotated: false,
    groupPolicies,
    signerPublicKeys: rematSigners,
    userTargets: targets.map((t) => ({
      keyFingerprint: t.keyFingerprint,
      publicKeyBase64: t.publicKeyBase64,
      userDeviceStateHash: t.userDeviceStateHash,
      userId: t.userId,
      userKeyEpoch: t.userKeyEpoch,
    })),
  };
}

async function prepareGroupContainerGrantPayload(
  input: CommitEngineGroupContainerGrantInput,
  signer: EnginePolicySigner,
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
  const adminsHead = policyHeadFromBundle(adminsBundle);
  const isAdminsGroup = input.groupId === descriptor.adminGroupId;
  const externalAuthority: EngineGroupHead | null =
    isAdminsGroup || adminsHead.principalType !== "group"
      ? null
      : { ...adminsHead, principalType: "group" };
  const nextGrants = [
    ...input.groupBundle.currentGrants.filter(
      (g) => g.containerId !== input.containerId,
    ),
    { accessLevel: input.accessLevel, containerId: input.containerId },
  ];
  const groupPolicy = await buildEngineSetGroupGrantPolicy({
    current: input.groupBundle,
    externalAuthority,
    nextGrants,
    signer,
  });
  const nextGroupHead = await policyHeadFromRequest(groupPolicy);
  const { adminTargets, targetCache } = await resolveGrantCommitUserTargets(
    input,
    adminsBundle,
  );
  const unwrapSecretKeys = resolveEncryptionSecretKeys(input.runtime.crypto);
  const organizationPolicy = await buildEngineOrgDirectorySuccessor({
    adminProjection: adminsBundle.currentProjection,
    adminTargets,
    client: input.client,
    currentOrg: orgBundle,
    nextDescriptor: replaceDescriptorGroupHead(descriptor, nextGroupHead),
    signer,
    unwrapSecretKeys,
  });
  const allGroupBundles = await loadAllOrgGroupBundles(input, {
    adminsBundle,
    adminsExternalAuthority,
    descriptor,
    groupPolicy,
  });
  const rematerialize = await buildGrantRematerializeInput(input, {
    allGroupBundles,
    nextGrants,
    targetCache,
    unwrapSecretKeys,
  });
  return { groupPolicy, nextGroupHead, organizationPolicy, rematerialize };
}

async function dispatchGroupContainerGrantCommit(
  input: CommitEngineGroupContainerGrantInput,
  signerContext: PolicyCommitSignerContext,
  identityTrustDomain: string,
  payload: Awaited<ReturnType<typeof prepareGroupContainerGrantPayload>>,
): Promise<boolean> {
  const readModelCursor =
    input.readModel.state?.cursor ?? input.readModel.appliedCursor ?? undefined;
  const outcome = await runEngineRemoteOrgWorkflow(input.client, {
    groupId: input.groupId,
    operation: "addUserToGroup",
    ...(readModelCursor ? { readModelCursor } : {}),
    rematerialize: payload.rematerialize,
    request: {
      groupPolicy: payload.groupPolicy,
      organizationPolicy: payload.organizationPolicy,
    },
    scope: {
      ...(signerContext.deviceSigner
        ? { deviceSigner: signerContext.deviceSigner }
        : {}),
      identityTrustDomain,
      organizationId: input.organizationId,
      signingFingerprint: signerContext.signer.signingFingerprint,
      userId: input.callerUserId,
    },
    signingPublicKeyBase64: bytesToBase64(signerContext.liveSigner.publicKey),
    signingSecretKeyBase64: bytesToBase64(signerContext.liveSigner.secretKey),
  });
  if (readRecordField(outcome, "outcome") !== "committed") {
    const errMsg = readNonEmptyString(readRecordField(outcome, "error"));
    throw new Error(errMsg ?? "Container group grant commit failed");
  }
  if (input.expectedGroupName) {
    cacheEngineCustomGroupName(
      input.client,
      input.groupId,
      payload.nextGroupHead.stateHash,
      input.expectedGroupName,
    );
  }
  if (readRecordField(outcome, "readModelApplied") !== true) {
    await runEngineRemoteOrgWorkflow(input.client, {
      operation: "syncReadModel",
      organizationId: input.organizationId,
      requesterUserId: input.callerUserId,
    }).catch(() => undefined);
  }
  return true;
}

export async function commitEngineGroupContainerGrant(
  input: CommitEngineGroupContainerGrantInput,
): Promise<boolean> {
  const identityTrustDomain = input.apiBaseUrl
    ? resolveCanonicalApiOrigin(input.apiBaseUrl)
    : null;
  const signerContext = identityTrustDomain
    ? await createPolicyCommitSigner(
        input.runtime,
        input.callerUserId,
        input.rootSigningKeyFingerprint,
      )
    : null;
  if (!identityTrustDomain || !signerContext) return false;
  const payload = await prepareGroupContainerGrantPayload(
    input,
    signerContext.signer,
  );
  return dispatchGroupContainerGrantCommit(
    input,
    signerContext,
    identityTrustDomain,
    payload,
  );
}
