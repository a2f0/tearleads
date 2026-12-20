import { bytesToBase64 } from "@tearleads/encoding";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import {
  callerDeviceSignerOf,
  type EngineOrgSigner,
  resolveEngineOrgSigner,
} from "./engineOrgSigner";
import { collectEnginePolicySigners } from "./enginePolicyResolution";

/** The signed-in user who reads verified policies, or null without one. */
export async function resolvePolicyReader(input: {
  readonly apiBaseUrl?: string | undefined;
  readonly client: EngineClient;
  readonly tearleads: Tearleads;
}) {
  const { apiBaseUrl, client, tearleads } = input;
  const runtime = tearleads.runtime.input();
  const organizationId =
    runtime.auth.organizationId ?? tearleads.session.organizationId;
  const userId = runtime.auth.userId ?? tearleads.session.userId;
  const rootSigningFingerprint =
    runtime.crypto.signingFingerprint ?? tearleads.identity.signingFingerprint;
  if (
    !runtime.auth.isAuthenticated ||
    !organizationId ||
    !userId ||
    !rootSigningFingerprint
  ) {
    return null;
  }
  const signer = await resolveEngineOrgSigner({
    apiBaseUrl,
    client,
    crypto: runtime.crypto,
    rootFingerprint: rootSigningFingerprint,
    userId,
  });
  if (!signer) return null;
  return { organizationId, rootSigningFingerprint, runtime, signer, userId };
}

/** Keys of everyone whose signature a policy of the organization may carry. */
export async function resolvePolicyReaderSigners(input: {
  readonly apiBaseUrl: string | undefined;
  readonly client: EngineClient;
  readonly directoryUsers: ReadonlyArray<{
    readonly signingKeyFingerprint: string | null;
    readonly userId: string;
  }>;
  readonly rootSigningFingerprint: string;
  readonly runtime: ReturnType<Tearleads["runtime"]["input"]>;
  readonly signer: EngineOrgSigner;
  readonly userId: string;
}) {
  const {
    apiBaseUrl,
    client,
    directoryUsers,
    rootSigningFingerprint,
    runtime,
    signer,
    userId,
  } = input;
  return collectEnginePolicySigners({
    apiBaseUrl,
    callerDeviceSigner: callerDeviceSignerOf(signer, userId),
    callerRootSigner: {
      signingKeyFingerprint: rootSigningFingerprint,
      signingPublicKeyBase64: runtime.crypto.signingKeyPair
        ? bytesToBase64(runtime.crypto.signingKeyPair.signingPublicKey)
        : null,
      userId,
    },
    client,
    directoryUsers,
  });
}
