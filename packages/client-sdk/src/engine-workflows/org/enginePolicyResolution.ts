import type { EngineRemotePolicyHistorySignerInput } from "@tearleads/core/engine-wasm";
import type { EngineClient } from "../../engine";
import {
  readNonEmptyString,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";

export {
  loadEnginePrincipalPolicyBundle,
  loadEnginePrincipalPolicyHistory,
} from "./enginePolicyHistoryHelpers";

export type { EngineOrgMetadataContainer } from "./enginePolicyMetadata";
export {
  loadEngineOrgMetadataContainer,
  openEngineGroupName,
  parseEngineOrgAuthorityDescriptor,
} from "./enginePolicyMetadata";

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

async function importCallerRootPolicySigner(
  client: EngineClient,
  callerRootSigner: {
    readonly signingKeyFingerprint: string;
    readonly userId: string;
  },
  push: PushPolicySigner,
): Promise<void> {
  const expectedFp = readNonEmptyString(callerRootSigner.signingKeyFingerprint);
  if (!expectedFp) return;
  const imported = await runEngineRemoteOrgWorkflow(client, {
    expectedSigningKeyFingerprint: expectedFp,
    operation: "importVerifiedUser",
    provenance: "observed",
    useCachedPin: true,
    userId: callerRootSigner.userId,
  }).catch(() => null);
  if (!imported) return;
  const signingPublicKeyBase64 = readNonEmptyString(
    readRecordField(imported, "signingPublicKey"),
  );
  const verifiedFp = readNonEmptyString(
    readRecordField(imported, "signingKeyFingerprint"),
  );
  if (!signingPublicKeyBase64 || verifiedFp !== expectedFp) {
    return;
  }
  push(callerRootSigner.userId, verifiedFp, signingPublicKeyBase64, "root");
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
}): Promise<ReadonlyArray<EngineCollectedPolicySigner>> {
  const indexByKey = new Map<string, number>();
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
  if (!input.callerRootSigner.signingPublicKeyBase64) {
    await importCallerRootPolicySigner(
      input.client,
      input.callerRootSigner,
      push,
    );
  }
  return signers;
}
