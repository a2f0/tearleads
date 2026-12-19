import { toFingerprint } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { resolveSignerMaterial } from "../engineLiveSyncCredentials";
import { collectEnginePolicySigners } from "./enginePolicyResolution";

/** The signed-in user who reads verified policies, or null without one. */
export function resolvePolicyReader(tearleads: Tearleads) {
  const runtime = tearleads.runtime.input();
  const organizationId =
    runtime.auth.organizationId ?? tearleads.session.organizationId;
  const userId = runtime.auth.userId ?? tearleads.session.userId;
  const rootSigningFingerprint =
    runtime.crypto.signingFingerprint ?? tearleads.identity.signingFingerprint;
  const liveSigner = resolveSignerMaterial(
    runtime.crypto,
    rootSigningFingerprint,
  );
  if (
    !runtime.auth.isAuthenticated ||
    !organizationId ||
    !userId ||
    !rootSigningFingerprint ||
    !liveSigner
  ) {
    return null;
  }
  return {
    liveSigner,
    organizationId,
    rootSigningFingerprint,
    runtime,
    userId,
  };
}

/** Keys of everyone whose signature a policy of the organization may carry. */
export async function resolvePolicyReaderSigners(input: {
  readonly apiBaseUrl: string | undefined;
  readonly client: EngineClient;
  readonly directoryUsers: ReadonlyArray<{
    readonly signingKeyFingerprint: string | null;
    readonly userId: string;
  }>;
  readonly liveSigner: NonNullable<ReturnType<typeof resolveSignerMaterial>>;
  readonly rootSigningFingerprint: string;
  readonly runtime: ReturnType<Tearleads["runtime"]["input"]>;
  readonly userId: string;
}) {
  const {
    apiBaseUrl,
    client,
    directoryUsers,
    liveSigner,
    rootSigningFingerprint,
    runtime,
    userId,
  } = input;
  const signerFingerprint = await toFingerprint(liveSigner.publicKey);
  const callerDeviceSigner = runtime.crypto.artifactSigner
    ? {
        fingerprint: signerFingerprint,
        publicKeyBase64: bytesToBase64(liveSigner.publicKey),
        userId,
      }
    : null;
  return collectEnginePolicySigners({
    apiBaseUrl,
    callerDeviceSigner,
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
