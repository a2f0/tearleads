import { toFingerprint } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { UnverifiedUserIdentityError } from "../../data/trustedUserIdentity/admission";
import type { EngineClient } from "../../engine";
import type { ContainerContentsStoreRuntime } from "../../workflows/shared/shellRuntimeTypes";
import {
  buildSyncCredentialsPayload,
  resolveEncryptionSecretKeys,
} from "../engineLiveSyncCredentials";
import { readNonEmptyString, readRecordField } from "../engineRemoteWorkflow";
import {
  callerDeviceSignerOf,
  resolveEngineOrgSigner,
} from "./engineOrgSigner";

export async function resolveShareAuthorContext(input: {
  readonly apiBaseUrl: string | undefined;
  readonly client: EngineClient;
  readonly organizationId: string;
  readonly runtime: Pick<ContainerContentsStoreRuntime, "auth" | "crypto">;
}) {
  const { apiBaseUrl, client, organizationId, runtime } = input;
  const callerUserId = runtime.auth.userId;
  const rootSigningKeyFingerprint =
    readNonEmptyString(runtime.crypto.signingFingerprint) ??
    (runtime.crypto.signingKeyPair
      ? await toFingerprint(runtime.crypto.signingKeyPair.signingPublicKey)
      : null);
  if (!callerUserId || !rootSigningKeyFingerprint) return null;
  const signer = await resolveEngineOrgSigner({
    apiBaseUrl,
    client,
    crypto: runtime.crypto,
    rootFingerprint: rootSigningKeyFingerprint,
    userId: callerUserId,
  });
  if (!signer) return null;
  const credentials = await buildSyncCredentialsPayload({
    encryptionKeys: resolveEncryptionSecretKeys(runtime.crypto),
    organizationId,
    signer: signer.credentials,
    userId: callerUserId,
  });
  const rootSigningPublicKeyBase64 = runtime.crypto.signingKeyPair
    ? bytesToBase64(runtime.crypto.signingKeyPair.signingPublicKey)
    : null;
  return {
    callerDeviceSigner: callerDeviceSignerOf(signer, callerUserId),
    callerUserId,
    credentials,
    rootSigningKeyFingerprint,
    rootSigningPublicKeyBase64,
    signer,
  };
}

/** Throws if the engine's `answer` is that it knows nobody who vouches for the user. */
export function throwUnlessVouchedFor(
  answer: Readonly<Record<string, unknown>>,
  userId: string,
): void {
  const status = readRecordField(answer, "status");
  if (status === "refused") {
    throw new Error(
      readNonEmptyString(readRecordField(answer, "error")) ??
        "Recipient identity verification failed",
    );
  }
  if (status === "unvouched") throw new UnverifiedUserIdentityError(userId);
}
