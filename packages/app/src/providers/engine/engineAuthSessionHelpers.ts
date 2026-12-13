import {
  type EngineClient,
  type SessionTwoFactorCode,
  type Tearleads,
  TwoFactorLoginError,
  type TwoFactorLoginErrorCode,
  type UserDeviceDescriptor,
} from "@tearleads/client-sdk";
import type {
  EngineRemoteDeviceDescriptorInput,
  EngineRemoteRootKeysInput,
  EngineRemoteTwoFactorInput,
} from "@tearleads/core/engine-wasm";
import { bytesToBase64 } from "@tearleads/encoding";
import { sqliteDbNameForSigningFingerprint } from "../db/sqliteDbName";
import type { EngineHostSnapshot } from "./EngineProvider";
import { resolveCanonicalApiOrigin } from "./engineLiveSyncCredentials";
import {
  EngineRemoteWorkflowError,
  readNonEmptyString,
  readRecordField,
} from "./engineRemoteWorkflow";

const TWO_FACTOR_LOGIN_CODE_MAP: ReadonlyMap<string, TwoFactorLoginErrorCode> =
  new Map<string, TwoFactorLoginErrorCode>([
    ["two_factor_invalid", "two_factor_invalid"],
    ["two_factor_locked", "two_factor_locked"],
    ["two_factor_required", "two_factor_required"],
  ]);

/**
 * Resolves the ready `EngineClient` only when it belongs to
 * `expectedSigningFingerprint` (preventing identity switches from writing to
 * the previous identity's open SQLite database before the lifecycle switches).
 */
export function resolveReadyEngineClientForIdentity(
  snapshot: EngineHostSnapshot | null | undefined,
  expectedSigningFingerprint?: string | null,
): EngineClient | null {
  if (snapshot?.engineState.status !== "ready") {
    return null;
  }
  if (
    snapshot.lifecycle.hasLifecycleOwner &&
    expectedSigningFingerprint !== undefined
  ) {
    if (expectedSigningFingerprint === null) {
      return null;
    }
    const expectedDbName = sqliteDbNameForSigningFingerprint(
      expectedSigningFingerprint,
    );
    if (
      snapshot.engineState.target?.dbName !== expectedDbName ||
      snapshot.lifecycle.activeDbName !== expectedDbName
    ) {
      return null;
    }
  }
  return snapshot.engineState.client;
}

export function mapSessionTwoFactorInput(
  twoFactor: SessionTwoFactorCode | undefined,
): EngineRemoteTwoFactorInput | undefined {
  if (!twoFactor) return undefined;
  return {
    code: twoFactor.code,
    method: twoFactor.method,
    ...(twoFactor.rememberDevice !== undefined
      ? { rememberDevice: twoFactor.rememberDevice }
      : {}),
  };
}

export function mapDeviceDescriptorInput(
  descriptor: UserDeviceDescriptor | null | undefined,
): EngineRemoteDeviceDescriptorInput | undefined {
  if (!descriptor) return undefined;
  return {
    platform: descriptor.platform,
    ...(descriptor.os ? { os: descriptor.os } : {}),
  };
}

export function translateEngineAuthError(error: unknown): never {
  if (error instanceof EngineRemoteWorkflowError) {
    const twoFactorCode = error.errorCode
      ? TWO_FACTOR_LOGIN_CODE_MAP.get(error.errorCode)
      : undefined;
    if (twoFactorCode) {
      throw new TwoFactorLoginError(twoFactorCode);
    }
    if (error.errorCode === "account_suspended") {
      // `@tearleads/client-sdk` does not re-export `AccountSuspendedError` and
      // `packages/app` does not depend on `@tearleads/api-client`; app and SDK
      // callers (`useAuthenticateAction.ts`, `sessionLoginRefusal.ts`) match by
      // `error instanceof Error && error.name === "AccountSuspendedError"`.
      const suspended = new Error(error.message);
      suspended.name = "AccountSuspendedError";
      throw suspended;
    }
  }
  throw error;
}

export function buildRootKeysFromIdentity(
  identity: Tearleads["identity"],
): EngineRemoteRootKeysInput | null {
  const { encapsulationKeyPair, signingKeyPair } = identity;
  if (!signingKeyPair || !encapsulationKeyPair) {
    return null;
  }
  return {
    recoveryPublicKeyBase64: bytesToBase64(encapsulationKeyPair.publicKey),
    recoverySecretKeyBase64: bytesToBase64(encapsulationKeyPair.secretKey),
    signingPublicKeyBase64: bytesToBase64(signingKeyPair.signingPublicKey),
    signingSecretKeyBase64: bytesToBase64(signingKeyPair.signingPrivateKey),
  };
}

export async function bootstrapEngineLocalRootContainer(
  client: EngineClient,
  tearleads: Tearleads,
  isCurrent: () => boolean = () => true,
): Promise<string | null> {
  const existingContainerId = tearleads.session.containerId;
  const organizationId = tearleads.session.organizationId;
  const result = await client.dispatch({
    ...(existingContainerId ? { containerId: existingContainerId } : {}),
    method: "bootstrapLocalRootContainer",
    ...(organizationId ? { organizationId } : {}),
  });
  if (result.kind !== "localRootBootstrapped") {
    throw new Error(
      `Unexpected bootstrapLocalRootContainer response kind: ${result.kind}`,
    );
  }
  if (!isCurrent()) {
    return null;
  }
  const { containerId } = result.result;
  if (tearleads.session.containerId !== containerId) {
    tearleads.session.setContext({ containerId });
  }
  return containerId;
}

export async function readEngineBoundUserId(
  client: EngineClient,
  apiBaseUrl: string,
  signingKeyFingerprint: string,
): Promise<string | null> {
  const identityTrustDomain = resolveCanonicalApiOrigin(apiBaseUrl);
  if (!identityTrustDomain) {
    return null;
  }
  const result = await client.dispatch({
    identityTrustDomain,
    method: "getBoundUserId",
    signingKeyFingerprint,
  });
  return result.kind === "boundUserId" ? result.userId : null;
}

export async function recordEngineIdentityAccountBinding(
  client: EngineClient,
  apiBaseUrl: string,
  tearleads: Tearleads,
  userId: string,
): Promise<void> {
  const identityTrustDomain = resolveCanonicalApiOrigin(apiBaseUrl);
  const { encapsulationKeyPair, signingKeyPair } = tearleads.identity;
  if (!identityTrustDomain || !signingKeyPair || !encapsulationKeyPair) {
    return;
  }
  await client.dispatch({
    input: {
      encapsulationPublicKeyBase64: bytesToBase64(
        encapsulationKeyPair.publicKey,
      ),
      identityTrustDomain,
      provenance: "self",
      signingPublicKeyBase64: bytesToBase64(signingKeyPair.signingPublicKey),
      userId,
    },
    method: "setIdentityAccountBinding",
  });
}

export function applyAuthenticatedEngineSession(
  tearleads: Tearleads,
  data: Readonly<Record<string, unknown>>,
): boolean {
  const token = readNonEmptyString(readRecordField(data, "token"));
  const userId = readNonEmptyString(readRecordField(data, "userId"));
  if (!token || !userId) {
    return false;
  }
  const organizationId = readNonEmptyString(
    readRecordField(data, "organizationId"),
  );
  const rootContainerId = readNonEmptyString(
    readRecordField(data, "rootContainerId"),
  );
  const isRoot = readRecordField(data, "isRoot") === true;
  const twoFactorDeviceToken = readNonEmptyString(
    readRecordField(data, "twoFactorDeviceToken"),
  );
  const previous = tearleads.session.snapshot;
  tearleads.session.setContext({
    authToken: token,
    containerId: rootContainerId ?? previous.containerId,
    defaultOrganizationId: organizationId ?? previous.defaultOrganizationId,
    isAuthenticated: true,
    isRoot,
    organizationId:
      organizationId ??
      previous.organizationId ??
      previous.defaultOrganizationId,
    pendingInitialSignIn: false,
    ...(twoFactorDeviceToken !== null ? { twoFactorDeviceToken } : {}),
    userId,
  });
  return true;
}
