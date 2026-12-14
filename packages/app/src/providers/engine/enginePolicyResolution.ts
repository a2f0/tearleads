import type { EngineClient } from "@tearleads/client-sdk";
import type {
  EngineOrgDirectoryUserSummary,
  EngineRemotePolicyHistorySignerInput,
} from "@tearleads/core/engine-wasm";
import { computeUserIdentityBundleFingerprint } from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import {
  type PrincipalPolicyBundleResponse,
  PrincipalPolicyBundleResponseSchema,
} from "@tearleads/validators/response";
import { resolveCanonicalApiOrigin } from "./engineLiveSyncCredentials";
import {
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteAuthWorkflow,
  runEngineRemoteOrgWorkflow,
} from "./engineRemoteWorkflow";

export type {
  EngineOrgAuthorityDescriptor,
  EngineOrgMetadataKeyring,
} from "./enginePolicyMetadata";
export {
  canonicalGroupNameKey,
  decryptEngineSignedGroupName,
  encodeEngineOrgAuthorityDescriptor,
  hasForbiddenGroupNameCharacter,
  loadEngineOrgMetadataKeyring,
  parseEngineOrgAuthorityDescriptor,
} from "./enginePolicyMetadata";

export interface EngineVerifiedDeviceSigner {
  readonly deviceId: string;
  readonly signingKeyFingerprint: string;
  readonly signingPublicKeyBase64: string;
}

export interface EngineResolvedUserTarget {
  readonly deviceSigners: ReadonlyArray<EngineVerifiedDeviceSigner>;
  readonly encapsulationKeyFingerprint: string;
  readonly encapsulationPublicKeyBase64: string;
  readonly identityBundleFingerprint: string;
  readonly keyFingerprint: string;
  readonly publicKeyBase64: string;
  readonly signingKeyFingerprint: string;
  readonly signingPublicKeyBase64: string;
  readonly userDeviceStateHash: string;
  readonly userId: string;
  readonly userKeyEpoch: number;
}

function parseDeviceSigners(
  data: Readonly<Record<string, unknown>>,
): EngineVerifiedDeviceSigner[] {
  const raw = readRecordField(data, "deviceSigners");
  if (!Array.isArray(raw)) return [];
  const out: EngineVerifiedDeviceSigner[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const deviceId = readNonEmptyString(readRecordField(item, "deviceId"));
    const signingKeyFingerprint = readNonEmptyString(
      readRecordField(item, "signingKeyFingerprint"),
    );
    const signingPublicKeyBase64 = readNonEmptyString(
      readRecordField(item, "signingPublicKeyBase64"),
    );
    if (deviceId && signingKeyFingerprint && signingPublicKeyBase64) {
      out.push({ deviceId, signingKeyFingerprint, signingPublicKeyBase64 });
    }
  }
  return out;
}

function parseImportedUserKeys(
  imported: Readonly<Record<string, unknown>>,
  expectedSigningKeyFingerprint?: string | null | undefined,
): {
  readonly encapsulationKeyFingerprint: string;
  readonly encapsulationPublicKeyBase64: string;
  readonly signingKeyFingerprint: string;
  readonly signingPublicKeyBase64: string;
} | null {
  const signingKeyFingerprint = readNonEmptyString(
    readRecordField(imported, "signingKeyFingerprint"),
  );
  const signingPublicKeyBase64 = readNonEmptyString(
    readRecordField(imported, "signingPublicKey"),
  );
  const encapsulationPublicKeyBase64 = readNonEmptyString(
    readRecordField(imported, "encapsulationPublicKey"),
  );
  const encapsulationKeyFingerprint = readNonEmptyString(
    readRecordField(imported, "encapsulationKeyFingerprint"),
  );
  if (
    !signingKeyFingerprint ||
    !signingPublicKeyBase64 ||
    !encapsulationPublicKeyBase64 ||
    !encapsulationKeyFingerprint
  ) {
    return null;
  }
  if (
    expectedSigningKeyFingerprint &&
    signingKeyFingerprint !== expectedSigningKeyFingerprint
  ) {
    return null;
  }
  return {
    encapsulationKeyFingerprint,
    encapsulationPublicKeyBase64,
    signingKeyFingerprint,
    signingPublicKeyBase64,
  };
}

function parseVerifiedDeviceHead(
  deviceState: Readonly<Record<string, unknown>>,
): {
  readonly deviceSigners: EngineVerifiedDeviceSigner[];
  readonly keyFingerprint: string;
  readonly publicKeyBase64: string;
  readonly userDeviceStateHash: string;
  readonly userKeyEpoch: number;
} | null {
  if (readRecordField(deviceState, "present") !== true) return null;
  const userDeviceStateHash = readNonEmptyString(
    readRecordField(deviceState, "headStateHash"),
  );
  const rawEpoch = readRecordField(deviceState, "headKeyEpoch");
  const userKeyEpoch =
    typeof rawEpoch === "number" &&
    Number.isSafeInteger(rawEpoch) &&
    rawEpoch >= 1
      ? rawEpoch
      : null;
  const publicKeyBase64 = readNonEmptyString(
    readRecordField(deviceState, "headUserEncryptionPublicKey"),
  );
  const keyFingerprint = readNonEmptyString(
    readRecordField(deviceState, "headUserEncryptionKeyFingerprint"),
  );
  if (
    !userDeviceStateHash ||
    userKeyEpoch === null ||
    !publicKeyBase64 ||
    !keyFingerprint
  ) {
    return null;
  }
  return {
    deviceSigners: parseDeviceSigners(deviceState),
    keyFingerprint,
    publicKeyBase64,
    userDeviceStateHash,
    userKeyEpoch,
  };
}

export async function resolveEngineUserEncryptionTarget(input: {
  readonly apiBaseUrl?: string | undefined;
  readonly cache?: Map<string, EngineResolvedUserTarget> | undefined;
  readonly client: EngineClient;
  readonly expectedSigningKeyFingerprint?: string | null | undefined;
  readonly useCachedPin?: boolean | undefined;
  readonly userId: string;
}): Promise<EngineResolvedUserTarget | null> {
  const cached = input.cache?.get(input.userId);
  if (cached) return cached;
  const trustDomain = input.apiBaseUrl
    ? resolveCanonicalApiOrigin(input.apiBaseUrl)
    : null;
  if (input.apiBaseUrl !== undefined && !trustDomain) return null;
  const imported = await runEngineRemoteOrgWorkflow(input.client, {
    ...(input.expectedSigningKeyFingerprint
      ? { expectedSigningKeyFingerprint: input.expectedSigningKeyFingerprint }
      : {}),
    operation: "importVerifiedUser",
    provenance: "observed",
    useCachedPin: input.useCachedPin ?? true,
    userId: input.userId,
  });
  const importedKeys = parseImportedUserKeys(
    imported,
    input.expectedSigningKeyFingerprint,
  );
  if (!importedKeys) return null;
  const deviceState = await runEngineRemoteAuthWorkflow(input.client, {
    operation: "deviceStateRead",
    rootRecoveryPublicKeyBase64: importedKeys.encapsulationPublicKeyBase64,
    rootSigningPublicKeyBase64: importedKeys.signingPublicKeyBase64,
    ...(input.useCachedPin !== false ? { useCachedEnrollment: true } : {}),
    userId: input.userId,
  });
  const deviceHead = parseVerifiedDeviceHead(deviceState);
  if (!deviceHead) return null;
  const identityBundleFingerprint = trustDomain
    ? await computeUserIdentityBundleFingerprint({
        encapsulationPublicKey: base64ToBytes(
          importedKeys.encapsulationPublicKeyBase64,
        ),
        identityTrustDomain: trustDomain,
        signingPublicKey: base64ToBytes(importedKeys.signingPublicKeyBase64),
        userId: input.userId,
      })
    : "";
  const resolved: EngineResolvedUserTarget = {
    ...importedKeys,
    ...deviceHead,
    identityBundleFingerprint,
    userId: input.userId,
  };
  input.cache?.set(input.userId, resolved);
  return resolved;
}

type PushPolicySigner = (
  userId: string,
  signingKeyFingerprint: string,
  signingPublicKeyBase64: string,
) => void;

function addResolvedTargetSigners(
  resolvedTargets: ReadonlyMap<string, EngineResolvedUserTarget> | undefined,
  push: PushPolicySigner,
): void {
  if (!resolvedTargets) return;
  for (const target of resolvedTargets.values()) {
    push(
      target.userId,
      target.signingKeyFingerprint,
      target.signingPublicKeyBase64,
    );
    for (const dev of target.deviceSigners) {
      push(
        target.userId,
        dev.signingKeyFingerprint,
        dev.signingPublicKeyBase64,
      );
    }
  }
}

async function importCandidatePolicySigner(
  client: EngineClient,
  user: {
    readonly signingKeyFingerprint: string | null;
    readonly userId: string;
  },
  seen: ReadonlySet<string>,
  push: PushPolicySigner,
): Promise<void> {
  const expectedFp = readNonEmptyString(user.signingKeyFingerprint);
  if (!expectedFp || seen.has(`${user.userId}:${expectedFp}`)) return;
  const imported = await runEngineRemoteOrgWorkflow(client, {
    expectedSigningKeyFingerprint: expectedFp,
    operation: "importVerifiedUser",
    provenance: "observed",
    useCachedPin: true,
    userId: user.userId,
  }).catch(() => null);
  if (!imported) return;
  const signingPublicKeyBase64 = readNonEmptyString(
    readRecordField(imported, "signingPublicKey"),
  );
  const verifiedFp = readNonEmptyString(
    readRecordField(imported, "signingKeyFingerprint"),
  );
  if (signingPublicKeyBase64 && verifiedFp === expectedFp) {
    push(user.userId, verifiedFp, signingPublicKeyBase64);
  }
}

export async function collectEnginePolicySigners(input: {
  readonly apiBaseUrl?: string | undefined;
  readonly callerDeviceSigner?:
    | {
        readonly fingerprint: string;
        readonly publicKeyBase64: string;
        readonly userId: string;
      }
    | null
    | undefined;
  readonly callerRootSigner: {
    readonly signingKeyFingerprint: string;
    readonly signingPublicKeyBase64: string | null;
    readonly userId: string;
  };
  readonly client: EngineClient;
  readonly directoryUsers: ReadonlyArray<
    Pick<EngineOrgDirectoryUserSummary, "signingKeyFingerprint" | "userId">
  >;
  readonly resolvedTargets?:
    | ReadonlyMap<string, EngineResolvedUserTarget>
    | undefined;
}): Promise<ReadonlyArray<EngineRemotePolicyHistorySignerInput>> {
  const seen = new Set<string>();
  const signers: EngineRemotePolicyHistorySignerInput[] = [];
  const push: PushPolicySigner = (
    userId,
    signingKeyFingerprint,
    signingPublicKeyBase64,
  ) => {
    const key = `${userId}:${signingKeyFingerprint}`;
    if (seen.has(key)) return;
    seen.add(key);
    signers.push({ signingKeyFingerprint, signingPublicKeyBase64, userId });
  };
  if (input.callerRootSigner.signingPublicKeyBase64) {
    push(
      input.callerRootSigner.userId,
      input.callerRootSigner.signingKeyFingerprint,
      input.callerRootSigner.signingPublicKeyBase64,
    );
  }
  if (input.callerDeviceSigner) {
    push(
      input.callerDeviceSigner.userId,
      input.callerDeviceSigner.fingerprint,
      input.callerDeviceSigner.publicKeyBase64,
    );
  }
  addResolvedTargetSigners(input.resolvedTargets, push);
  const candidates: ReadonlyArray<{
    readonly signingKeyFingerprint: string | null;
    readonly userId: string;
  }> = [
    ...(input.callerRootSigner.signingPublicKeyBase64
      ? []
      : [
          {
            signingKeyFingerprint: input.callerRootSigner.signingKeyFingerprint,
            userId: input.callerRootSigner.userId,
          },
        ]),
    ...input.directoryUsers,
  ];
  for (const user of candidates) {
    await importCandidatePolicySigner(input.client, user, seen, push);
  }
  return signers;
}

export interface EngineVerifiedGroupHistoricalHead {
  readonly keyEpoch: number;
  readonly keyFingerprint: string;
  readonly memberUserIds: ReadonlyArray<string>;
  readonly stateHash: string;
  readonly version: number;
}

const historicalHeadsByBundle = new WeakMap<
  PrincipalPolicyBundleResponse,
  ReadonlyArray<EngineVerifiedGroupHistoricalHead>
>();

export function getEngineBundleHistoricalHeads(
  bundle: PrincipalPolicyBundleResponse,
): ReadonlyArray<EngineVerifiedGroupHistoricalHead> {
  return historicalHeadsByBundle.get(bundle) ?? [];
}

function extractProjectionUserIds(
  projection: ReadonlyArray<unknown>,
): string[] {
  const memberUserIds: string[] = [];
  for (const member of projection) {
    const uid = isPlainRecord(member)
      ? readNonEmptyString(readRecordField(member, "userId"))
      : null;
    if (uid) memberUserIds.push(uid);
  }
  return memberUserIds;
}

function parseHistoricalHeadEntry(
  entry: unknown,
): EngineVerifiedGroupHistoricalHead | null {
  if (!isPlainRecord(entry)) return null;
  const head = readRecordField(entry, "head");
  const projection = readRecordField(entry, "projection");
  if (!isPlainRecord(head) || !Array.isArray(projection)) return null;
  const version = readRecordField(head, "version");
  const keyEpoch = readRecordField(head, "keyEpoch");
  const stateHash = readNonEmptyString(readRecordField(head, "stateHash"));
  const keyFingerprint = readNonEmptyString(
    readRecordField(head, "keyFingerprint"),
  );
  if (
    typeof version !== "number" ||
    typeof keyEpoch !== "number" ||
    !stateHash ||
    !keyFingerprint
  ) {
    return null;
  }
  return {
    keyEpoch,
    keyFingerprint,
    memberUserIds: extractProjectionUserIds(projection),
    stateHash,
    version,
  };
}

export function extractEngineExternalAuthorityHistoricalHeads(
  rawAuthority: unknown,
): ReadonlyArray<EngineVerifiedGroupHistoricalHead> {
  if (!isPlainRecord(rawAuthority)) return [];
  const rawStates = readRecordField(rawAuthority, "states");
  if (!Array.isArray(rawStates)) return [];
  const seen = new Set<string>();
  const out: EngineVerifiedGroupHistoricalHead[] = [];
  for (const entry of rawStates) {
    const parsed = parseHistoricalHeadEntry(entry);
    if (!parsed || seen.has(parsed.stateHash)) continue;
    seen.add(parsed.stateHash);
    out.push(parsed);
  }
  return out;
}

export async function loadEnginePrincipalPolicyHistory(input: {
  readonly client: EngineClient;
  readonly externalAuthority?: Readonly<Record<string, unknown>> | undefined;
  readonly organizationId: string;
  readonly pinnedStateHash?: string | undefined;
  readonly principalId: string;
  readonly principalType: "group" | "organization";
  readonly signers: ReadonlyArray<EngineRemotePolicyHistorySignerInput>;
}): Promise<{
  readonly bundle: PrincipalPolicyBundleResponse;
  readonly externalAuthority: Readonly<Record<string, unknown>> | undefined;
}> {
  const history = await runEngineRemoteOrgWorkflow(input.client, {
    ...(input.externalAuthority
      ? { externalAuthority: input.externalAuthority }
      : {}),
    operation: "loadPolicyHistory",
    organizationId: input.organizationId,
    ...(input.pinnedStateHash
      ? { pinnedStateHash: input.pinnedStateHash }
      : {}),
    principalId: input.principalId,
    principalType: input.principalType,
    signers: input.signers,
  });
  const rawBundle = readRecordField(history, "currentBundle");
  if (!isPlainRecord(rawBundle)) {
    throw new Error(
      `Policy history for ${input.principalType}:${input.principalId} omitted currentBundle`,
    );
  }
  const rawAuthority = readRecordField(history, "externalAuthority");
  const bundle = PrincipalPolicyBundleResponseSchema.parse({
    ...rawBundle,
    previousStates: [],
  });
  const historicalHeads =
    extractEngineExternalAuthorityHistoricalHeads(rawAuthority);
  if (historicalHeads.length > 0) {
    historicalHeadsByBundle.set(bundle, historicalHeads);
  }
  return {
    bundle,
    externalAuthority: isPlainRecord(rawAuthority) ? rawAuthority : undefined,
  };
}

export async function loadEnginePrincipalPolicyBundle(input: {
  readonly client: EngineClient;
  readonly externalAuthority?: Readonly<Record<string, unknown>> | undefined;
  readonly organizationId: string;
  readonly pinnedStateHash?: string | undefined;
  readonly principalId: string;
  readonly principalType: "group" | "organization";
  readonly signers: ReadonlyArray<EngineRemotePolicyHistorySignerInput>;
}): Promise<PrincipalPolicyBundleResponse> {
  return (await loadEnginePrincipalPolicyHistory(input)).bundle;
}
