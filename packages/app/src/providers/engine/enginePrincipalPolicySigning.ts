import type { EngineClient } from "@tearleads/client-sdk";
import type { EngineRemoteGroupCommitRematInput } from "@tearleads/core/engine-wasm";
import {
  buildPrincipalStateSigningInput,
  computePrincipalStateHash,
  generateKemSeedAndKeyPair,
  normalizePrincipalContainerGrants,
  normalizePrincipalProjectionMembers,
  type PrincipalContainerGrant,
  type PrincipalPolicyExternalAuthority,
  type ReferencedPrincipalHead,
  signPrincipalState,
  toFingerprint,
  unwrapDek,
  wrapDekForRecipients,
} from "@tearleads/crypto";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import type {
  PrincipalMemberEnvelopeRequest,
  PrincipalProjectionMemberRequest,
  PutPrincipalPolicyRequest,
} from "@tearleads/validators/request";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import {
  type EngineOrgAuthorityDescriptor,
  type EngineResolvedUserTarget,
  encodeEngineOrgAuthorityDescriptor,
  getEngineBundleHistoricalHeads,
} from "./enginePolicyResolution";
import {
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "./engineRemoteWorkflow";

export interface EnginePolicySigner {
  readonly deviceId: string;
  readonly signingFingerprint: string;
  readonly signingPrivateKey: Uint8Array;
  readonly signingPublicKey: Uint8Array;
  readonly userId: string;
}

export type EngineGroupHead = ReferencedPrincipalHead & {
  readonly principalType: "group";
};

export function policyHeadFromBundle(
  bundle: PrincipalPolicyBundleResponse,
): ReferencedPrincipalHead {
  return {
    keyEpoch: bundle.currentState.keyEpoch,
    keyFingerprint: bundle.currentState.keyFingerprint,
    principalId: bundle.currentState.principalId,
    principalType: bundle.currentState.principalType,
    stateHash: bundle.currentState.stateHash,
    version: bundle.currentState.version,
  };
}

export async function policyHeadFromRequest(
  request: PutPrincipalPolicyRequest,
): Promise<ReferencedPrincipalHead> {
  const { state } = request;
  return {
    keyEpoch: state.keyEpoch,
    keyFingerprint: state.keyFingerprint,
    principalId: state.principalId,
    principalType: state.principalType,
    stateHash: await computePrincipalStateHash(state),
    version: state.version,
  };
}

export function replaceDescriptorGroupHead(
  descriptor: EngineOrgAuthorityDescriptor,
  nextHead: ReferencedPrincipalHead,
): EngineOrgAuthorityDescriptor {
  if (nextHead.principalType !== "group") {
    throw new Error("Organization directory can contain only group heads");
  }
  return {
    ...descriptor,
    groupHeads: [
      ...descriptor.groupHeads.filter(
        (h) => h.principalId !== nextHead.principalId,
      ),
      { ...nextHead, principalType: "group" },
    ],
  };
}

export function removeDescriptorGroupHead(
  descriptor: EngineOrgAuthorityDescriptor,
  groupId: string,
): EngineOrgAuthorityDescriptor {
  return {
    ...descriptor,
    groupHeads: descriptor.groupHeads.filter((h) => h.principalId !== groupId),
  };
}

export async function wrapPrincipalSecretForTargets(
  secretKey: Uint8Array,
  targets: ReadonlyArray<EngineResolvedUserTarget>,
): Promise<PrincipalMemberEnvelopeRequest[]> {
  if (targets.length === 0) return [];
  const sorted = [...targets].sort((a, b) =>
    a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0,
  );
  const wrapped = await wrapDekForRecipients(
    secretKey,
    sorted.map((t) => base64ToBytes(t.publicKeyBase64)),
  );
  return sorted.map((target, index) => {
    const env = wrapped[index];
    if (!env) {
      throw new Error(`Missing wrapped envelope for user ${target.userId}`);
    }
    return {
      kemCipherText: bytesToBase64(env.kemCipherText),
      memberKeyFingerprint: env.keyFingerprint,
      userDeviceStateHash: target.userDeviceStateHash,
      userId: target.userId,
      userKeyEpoch: target.userKeyEpoch,
      wrappedKey: bytesToBase64(env.wrappedKey),
    };
  });
}

export async function tryUnwrapExistingPrincipalSecret(
  bundle: PrincipalPolicyBundleResponse,
  unwrapSecretKeys: ReadonlyArray<Uint8Array>,
): Promise<Uint8Array | null> {
  const refs = bundle.currentMemberEnvelopes.envelopes.map((e) => ({
    kemCipherText: base64ToBytes(e.kemCipherText),
    keyFingerprint: e.memberKeyFingerprint,
    wrappedKey: base64ToBytes(e.wrappedKey),
  }));
  const expectedPk = base64ToBytes(bundle.currentState.encapsulationPublicKey);
  for (const sk of unwrapSecretKeys) {
    try {
      const secret = await unwrapDek(refs, sk);
      if (secret.byteLength !== 3168) continue;
      const embeddedPk = secret.subarray(1536, 1536 + 1568);
      if (
        embeddedPk.byteLength === expectedPk.byteLength &&
        embeddedPk.every((byte, idx) => byte === expectedPk[idx])
      ) {
        return secret;
      }
    } catch {
      // Try next secret key epoch.
    }
  }
  return null;
}

export function hasStaleEnvelopeEpoch(
  envelopes: PrincipalPolicyBundleResponse["currentMemberEnvelopes"]["envelopes"],
  targets: ReadonlyArray<EngineResolvedUserTarget>,
): boolean {
  const byUser = new Map(targets.map((t) => [t.userId, t]));
  return envelopes.some((env) => {
    const t = byUser.get(env.userId);
    return (
      t !== undefined &&
      (t.userKeyEpoch !== env.userKeyEpoch ||
        t.keyFingerprint !== env.memberKeyFingerprint)
    );
  });
}

export async function signEnginePolicyRequest(input: {
  readonly currentVersion?: number | undefined;
  readonly encapsulationPublicKey: string;
  readonly externalAuthority:
    | PrincipalPolicyExternalAuthority["currentHead"]
    | null;
  readonly grants: ReadonlyArray<PrincipalContainerGrant>;
  readonly keyEpoch: number;
  readonly keyFingerprint: string;
  readonly memberEnvelopes: ReadonlyArray<PrincipalMemberEnvelopeRequest>;
  readonly payloadCiphertext: string;
  readonly prevStateHash: string | null;
  readonly principalId: string;
  readonly principalType: "group" | "organization";
  readonly projection: ReadonlyArray<PrincipalProjectionMemberRequest>;
  readonly signer: EnginePolicySigner;
}): Promise<PutPrincipalPolicyRequest> {
  const projection = normalizePrincipalProjectionMembers(input.projection);
  const grants = normalizePrincipalContainerGrants(input.grants);
  const state = await signPrincipalState(
    await buildPrincipalStateSigningInput({
      encapsulationPublicKey: input.encapsulationPublicKey,
      externalAuthority: input.externalAuthority,
      grants,
      keyEpoch: input.keyEpoch,
      keyFingerprint: input.keyFingerprint,
      memberEnvelopes: [...input.memberEnvelopes],
      members: projection.map((m) => ({ userId: m.userId })),
      payloadCiphertext: input.payloadCiphertext,
      prevStateHash: input.prevStateHash,
      principalId: input.principalId,
      principalType: input.principalType,
      projection,
      signedAt: new Date().toISOString(),
      signerDeviceId: input.signer.deviceId,
      signerUserId: input.signer.userId,
      signerUserKeyFingerprint: input.signer.signingFingerprint,
      version: (input.currentVersion ?? 0) + 1,
    }),
    input.signer.signingPrivateKey,
  );
  return {
    encryptedPayload: { ciphertext: input.payloadCiphertext },
    grants,
    memberEnvelopes: [...input.memberEnvelopes],
    projection,
    state,
  };
}

export async function tryRewrapPrincipalEnvelopesViaEngine(input: {
  readonly bundle: PrincipalPolicyBundleResponse;
  readonly client: EngineClient;
  readonly targets: ReadonlyArray<EngineResolvedUserTarget>;
}): Promise<PrincipalMemberEnvelopeRequest[] | null> {
  if (input.targets.length === 0) return [];
  const data = await runEngineRemoteOrgWorkflow(input.client, {
    currentMemberEnvelopes: input.bundle.currentMemberEnvelopes.envelopes.map(
      (e) => ({
        kemCipherText: e.kemCipherText,
        memberKeyFingerprint: e.memberKeyFingerprint,
        userDeviceStateHash: e.userDeviceStateHash,
        userId: e.userId,
        userKeyEpoch: e.userKeyEpoch,
        wrappedKey: e.wrappedKey,
      }),
    ),
    expectedEncapsulationPublicKey:
      input.bundle.currentState.encapsulationPublicKey,
    operation: "rewrapPrincipalMemberEnvelopes",
    targets: input.targets.map((t) => ({
      publicKeyBase64: t.publicKeyBase64,
      userDeviceStateHash: t.userDeviceStateHash,
      userId: t.userId,
      userKeyEpoch: t.userKeyEpoch,
    })),
  }).catch(() => null);
  if (!data || readRecordField(data, "unwrapped") !== true) return null;
  const raw = readRecordField(data, "envelopes");
  if (!Array.isArray(raw) || raw.length !== input.targets.length) return null;
  const out: PrincipalMemberEnvelopeRequest[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) return null;
    const userId = readNonEmptyString(readRecordField(item, "userId"));
    const userDeviceStateHash = readNonEmptyString(
      readRecordField(item, "userDeviceStateHash"),
    );
    const userKeyEpoch = readRecordField(item, "userKeyEpoch");
    const memberKeyFingerprint = readNonEmptyString(
      readRecordField(item, "memberKeyFingerprint"),
    );
    const kemCipherText = readNonEmptyString(
      readRecordField(item, "kemCipherText"),
    );
    const wrappedKey = readNonEmptyString(readRecordField(item, "wrappedKey"));
    if (
      !userId ||
      !userDeviceStateHash ||
      typeof userKeyEpoch !== "number" ||
      !memberKeyFingerprint ||
      !kemCipherText ||
      !wrappedKey
    ) {
      return null;
    }
    out.push({
      kemCipherText,
      memberKeyFingerprint,
      userDeviceStateHash,
      userId,
      userKeyEpoch,
      wrappedKey,
    });
  }
  return out;
}

export async function buildEngineSetGroupGrantPolicy(input: {
  readonly current: PrincipalPolicyBundleResponse;
  readonly externalAuthority: EngineGroupHead | null;
  readonly nextGrants: ReadonlyArray<PrincipalContainerGrant>;
  readonly signer: EnginePolicySigner;
}): Promise<PutPrincipalPolicyRequest> {
  const isDirectAdmin = input.current.currentProjection.some(
    (m) => m.userId === input.signer.userId && m.role === "admin",
  );
  return signEnginePolicyRequest({
    currentVersion: input.current.currentState.version,
    encapsulationPublicKey: input.current.currentState.encapsulationPublicKey,
    externalAuthority: isDirectAdmin ? null : input.externalAuthority,
    grants: input.nextGrants,
    keyEpoch: input.current.currentState.keyEpoch,
    keyFingerprint: input.current.currentState.keyFingerprint,
    memberEnvelopes: input.current.currentMemberEnvelopes.envelopes,
    payloadCiphertext: input.current.currentPayload.ciphertext,
    prevStateHash: input.current.currentState.stateHash,
    principalId: input.current.currentState.principalId,
    principalType: "group",
    projection: input.current.currentProjection,
    signer: input.signer,
  });
}

export async function buildEngineOrgDirectorySuccessor(input: {
  readonly adminProjection: ReadonlyArray<PrincipalProjectionMemberRequest>;
  readonly adminTargets: ReadonlyArray<EngineResolvedUserTarget>;
  readonly client?: EngineClient | undefined;
  readonly currentOrg: PrincipalPolicyBundleResponse;
  readonly nextDescriptor: EngineOrgAuthorityDescriptor;
  readonly signer: EnginePolicySigner;
  readonly unwrapSecretKeys: ReadonlyArray<Uint8Array>;
}): Promise<PutPrincipalPolicyRequest> {
  const payloadCiphertext = encodeEngineOrgAuthorityDescriptor(
    input.nextDescriptor,
  );
  const curProj = input.currentOrg.currentProjection;
  const curEnvs = input.currentOrg.currentMemberEnvelopes.envelopes;
  const curIds = new Set(curProj.map((m) => m.userId));
  const nextIds = new Set(input.adminProjection.map((m) => m.userId));
  const sameAdmins =
    curIds.size === nextIds.size && [...nextIds].every((id) => curIds.has(id));
  const adminGrowthOnly =
    !sameAdmins && [...curIds].every((id) => nextIds.has(id));
  const epochsFresh = !hasStaleEnvelopeEpoch(curEnvs, input.adminTargets);

  let keyEpoch = input.currentOrg.currentState.keyEpoch;
  let encapsulationPublicKey =
    input.currentOrg.currentState.encapsulationPublicKey;
  let keyFingerprint = input.currentOrg.currentState.keyFingerprint;
  let memberEnvelopes: ReadonlyArray<PrincipalMemberEnvelopeRequest> = curEnvs;

  if (sameAdmins && epochsFresh) {
    // Keep current key & envelopes.
  } else if (adminGrowthOnly && epochsFresh) {
    const addedTargets = input.adminTargets.filter(
      (t) => !curIds.has(t.userId),
    );
    const existingSecret = await tryUnwrapExistingPrincipalSecret(
      input.currentOrg,
      input.unwrapSecretKeys,
    );
    let addedEnvs: PrincipalMemberEnvelopeRequest[] | null = null;
    if (existingSecret) {
      addedEnvs = await wrapPrincipalSecretForTargets(
        existingSecret,
        addedTargets,
      );
    } else if (input.client) {
      addedEnvs = await tryRewrapPrincipalEnvelopesViaEngine({
        bundle: input.currentOrg,
        client: input.client,
        targets: addedTargets,
      });
    }
    if (addedEnvs) {
      memberEnvelopes = [...curEnvs, ...addedEnvs].sort((a, b) =>
        a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0,
      );
    } else {
      const kem = generateKemSeedAndKeyPair();
      keyEpoch += 1;
      encapsulationPublicKey = bytesToBase64(kem.publicKey);
      keyFingerprint = await toFingerprint(kem.publicKey);
      memberEnvelopes = await wrapPrincipalSecretForTargets(
        kem.secretKey,
        input.adminTargets,
      );
    }
  } else {
    const kem = generateKemSeedAndKeyPair();
    keyEpoch += 1;
    encapsulationPublicKey = bytesToBase64(kem.publicKey);
    keyFingerprint = await toFingerprint(kem.publicKey);
    memberEnvelopes = await wrapPrincipalSecretForTargets(
      kem.secretKey,
      input.adminTargets,
    );
  }

  return signEnginePolicyRequest({
    currentVersion: input.currentOrg.currentState.version,
    encapsulationPublicKey,
    externalAuthority: null,
    grants: [],
    keyEpoch,
    keyFingerprint,
    memberEnvelopes,
    payloadCiphertext,
    prevStateHash: input.currentOrg.currentState.stateHash,
    principalId: input.nextDescriptor.organizationId,
    principalType: "organization",
    projection: input.adminProjection,
    signer: input.signer,
  });
}

export async function unwrapGroupSecretKeysByEpochId(
  bundles: ReadonlyArray<PrincipalPolicyBundleResponse>,
  unwrapSecretKeys: ReadonlyArray<Uint8Array>,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const bundle of bundles) {
    const s = bundle.currentState;
    if (s.principalType !== "group") continue;
    const secret = await tryUnwrapExistingPrincipalSecret(
      bundle,
      unwrapSecretKeys,
    );
    if (secret) {
      out[`group:${s.principalId}:${s.keyEpoch}:${s.stateHash}`] =
        bytesToBase64(secret);
    }
  }
  return out;
}

export async function buildRematGroupPolicyRef(
  previous: PrincipalPolicyBundleResponse,
  nextRequest?: PutPrincipalPolicyRequest | undefined,
): Promise<
  NonNullable<EngineRemoteGroupCommitRematInput["groupPolicies"]>[number]
> {
  const prevState = previous.currentState;
  const prevMembers = previous.currentProjection.map((m) => m.userId);
  const priorHistory = getEngineBundleHistoricalHeads(previous);
  if (!nextRequest) {
    const historicalHeads = priorHistory.filter(
      (h) => h.stateHash !== prevState.stateHash,
    );
    return {
      encapsulationPublicKeyBase64: prevState.encapsulationPublicKey,
      ...(historicalHeads.length > 0 ? { historicalHeads } : {}),
      keyEpoch: prevState.keyEpoch,
      keyFingerprint: prevState.keyFingerprint,
      memberUserIds: prevMembers,
      principalId: prevState.principalId,
      stateHash: prevState.stateHash,
      version: prevState.version,
    };
  }
  const nextHead = await policyHeadFromRequest(nextRequest);
  const seen = new Set<string>([nextHead.stateHash, prevState.stateHash]);
  const historicalHeads = [
    {
      keyEpoch: prevState.keyEpoch,
      keyFingerprint: prevState.keyFingerprint,
      memberUserIds: prevMembers,
      stateHash: prevState.stateHash,
      version: prevState.version,
    },
    ...priorHistory.filter((h) => {
      if (seen.has(h.stateHash)) return false;
      seen.add(h.stateHash);
      return true;
    }),
  ];
  return {
    encapsulationPublicKeyBase64: nextRequest.state.encapsulationPublicKey,
    historicalHeads,
    keyEpoch: nextHead.keyEpoch,
    keyFingerprint: nextHead.keyFingerprint,
    memberUserIds: nextRequest.projection.map((m) => m.userId),
    principalId: nextHead.principalId,
    stateHash: nextHead.stateHash,
    version: nextHead.version,
  };
}
