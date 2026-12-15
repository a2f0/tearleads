import type {
  EngineOrgDirectoryUserSummary,
  EngineRemotePolicyHistorySignerInput,
} from "@tearleads/core/engine-wasm";
import { computeUserIdentityBundleFingerprint } from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import type { EngineClient } from "../../engine";
import { resolveCanonicalApiOrigin } from "../engineLiveSyncCredentials";
import {
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteAuthWorkflow,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";

export type { EngineVerifiedGroupHistoricalHead } from "./enginePolicyHistoryHelpers";
export {
  extractEngineExternalAuthorityHistoricalHeads,
  getEngineBundleHistoricalHeads,
  loadEnginePrincipalPolicyBundle,
  loadEnginePrincipalPolicyHistory,
} from "./enginePolicyHistoryHelpers";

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

export interface EngineCollectedPolicySigner
  extends EngineRemotePolicyHistorySignerInput {
  readonly deviceId?: string | undefined;
}

type PushPolicySigner = (
  userId: string,
  signingKeyFingerprint: string,
  signingPublicKeyBase64: string,
  deviceId?: string | undefined,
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
      "root",
    );
    for (const dev of target.deviceSigners) {
      push(
        target.userId,
        dev.signingKeyFingerprint,
        dev.signingPublicKeyBase64,
        dev.deviceId,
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
  loadedDevices: Set<string>,
  push: PushPolicySigner,
): Promise<void> {
  const expectedFp = readNonEmptyString(user.signingKeyFingerprint);
  if (!expectedFp || loadedDevices.has(user.userId)) return;
  loadedDevices.add(user.userId);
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
  const encapsulationPublicKeyBase64 = readNonEmptyString(
    readRecordField(imported, "encapsulationPublicKey"),
  );
  const verifiedFp = readNonEmptyString(
    readRecordField(imported, "signingKeyFingerprint"),
  );
  if (!signingPublicKeyBase64 || verifiedFp !== expectedFp) {
    return;
  }
  push(user.userId, verifiedFp, signingPublicKeyBase64, "root");
  if (!encapsulationPublicKeyBase64) return;
  const deviceState = await runEngineRemoteAuthWorkflow(client, {
    operation: "deviceStateRead",
    rootRecoveryPublicKeyBase64: encapsulationPublicKeyBase64,
    rootSigningPublicKeyBase64: signingPublicKeyBase64,
    userId: user.userId,
  }).catch(() => null);
  if (!deviceState) return;
  for (const dev of parseDeviceSigners(deviceState)) {
    push(
      user.userId,
      dev.signingKeyFingerprint,
      dev.signingPublicKeyBase64,
      dev.deviceId,
    );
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
}): Promise<ReadonlyArray<EngineCollectedPolicySigner>> {
  const indexByKey = new Map<string, number>();
  const loadedDevices = new Set<string>(input.resolvedTargets?.keys() ?? []);
  const signers: EngineCollectedPolicySigner[] = [];
  const push: PushPolicySigner = (
    userId,
    signingKeyFingerprint,
    signingPublicKeyBase64,
    deviceId,
  ) => {
    const key = `${userId}:${signingKeyFingerprint}`;
    const existingIdx = indexByKey.get(key);
    if (existingIdx !== undefined) {
      const existing = signers[existingIdx];
      if (existing && !existing.deviceId && deviceId) {
        signers[existingIdx] = { ...existing, deviceId };
      }
      return;
    }
    indexByKey.set(key, signers.length);
    signers.push({
      ...(deviceId ? { deviceId } : {}),
      signingKeyFingerprint,
      signingPublicKeyBase64,
      userId,
    });
  };
  if (input.callerRootSigner.signingPublicKeyBase64) {
    push(
      input.callerRootSigner.userId,
      input.callerRootSigner.signingKeyFingerprint,
      input.callerRootSigner.signingPublicKeyBase64,
      "root",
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
    {
      signingKeyFingerprint: input.callerRootSigner.signingKeyFingerprint,
      userId: input.callerRootSigner.userId,
    },
    ...input.directoryUsers,
  ];
  for (const user of candidates) {
    await importCandidatePolicySigner(input.client, user, loadedDevices, push);
  }
  return signers;
}
