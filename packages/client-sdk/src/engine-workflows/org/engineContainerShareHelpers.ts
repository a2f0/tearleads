import { toFingerprint } from "@tearleads/crypto";
import { UnverifiedUserIdentityError } from "../../data/trustedUserIdentity/admission";
import type { EngineClient } from "../../engine";
import type { ContainerContentsStoreRuntime } from "../../workflows/shared/shellRuntimeTypes";
import type { OpenRootIdentityBinding } from "../auth/engineOpenIdentity";
import {
  buildSyncCredentialsPayload,
  resolveLiveSyncCallerKeys,
} from "../engineLiveSyncCredentials";
import { readNonEmptyString, readRecordField } from "../engineRemoteWorkflow";
import { resolveEngineOrgSigner } from "./engineOrgSigner";

export async function resolveShareAuthorContext(input: {
  readonly apiBaseUrl: string | undefined;
  readonly client: EngineClient;
  readonly isIdentityCurrent?: (() => boolean) | undefined;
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
  const callerKeys = resolveLiveSyncCallerKeys(
    runtime.crypto,
    rootSigningKeyFingerprint,
  );
  const credentials = await buildSyncCredentialsPayload({
    encryptionKeys: callerKeys.extraEncryptionKeys,
    openRootSigningFingerprint: callerKeys.openRootSigningFingerprint,
    organizationId,
    signer: signer.credentials,
    userId: callerUserId,
  });
  const openRoot: OpenRootIdentityBinding = {
    identity: runtime.crypto,
    isCurrent: input.isIdentityCurrent ?? (() => true),
  };
  return { callerUserId, credentials, openRoot, signer };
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
