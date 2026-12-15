import {
  createDocumentSignerDeviceId,
  DOCUMENTS_APP_KIND,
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
  enqueueClientWorkflow,
  raceWithAbort,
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
 * `expectedSigningFingerprint` and (when driven by `AppRuntimeLifecycleProvider`)
 * the runtime lifecycle has completed schema migration (`status === "ready"`),
 * preventing consumers from querying an unmigrated database or firing scope
 * resets when `dbStatus`/`dbId` flip from `"idle"` to `"ready"`.
 */
export function resolveReadyEngineClientForIdentity(
  snapshot: EngineHostSnapshot | null | undefined,
  expectedSigningFingerprint?: string | null,
): EngineClient | null {
  if (snapshot?.engineState.status !== "ready") {
    return null;
  }
  if (snapshot.lifecycle.hasLifecycleOwner) {
    if (snapshot.lifecycle.runtimeState?.status !== "ready") {
      return null;
    }
    if (expectedSigningFingerprint !== undefined) {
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

export function rethrowKnownEngineLoginError(error: unknown): void {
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
}

export function translateEngineAuthError(error: unknown): never {
  rethrowKnownEngineLoginError(error);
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

async function isEngineSyncActive(client: EngineClient): Promise<boolean> {
  try {
    const statusRes = await client.dispatch({ method: "syncStatus" });
    return (
      statusRes.kind === "syncStatus" && statusRes.status.lifecycle === "active"
    );
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      message.includes("sync_not_initialized") ||
      message.includes("sync runtime is not initialized")
    ) {
      return false;
    }
    throw error;
  }
}

export async function ensureUnauthenticatedEngineSyncActive(
  client: EngineClient,
  apiBaseUrl: string,
  signingFingerprint: string | null,
): Promise<void> {
  const apiOrigin = resolveCanonicalApiOrigin(apiBaseUrl);
  if (!apiOrigin) {
    return;
  }
  if (await isEngineSyncActive(client)) {
    return;
  }
  await enqueueClientWorkflow(client, async () => {
    if (await isEngineSyncActive(client)) {
      return;
    }
    await client.dispatch({
      config: {
        apiOrigin,
        appKind: DOCUMENTS_APP_KIND,
        deviceId: signingFingerprint
          ? createDocumentSignerDeviceId(signingFingerprint)
          : "pre-auth-device",
        userId: signingFingerprint
          ? `pre-auth-${signingFingerprint.slice(0, 12)}`
          : "pre-auth-user",
      },
      initialCrawl: false,
      method: "syncStart",
    });
  });
}

async function isEngineSyncAuthenticated(
  client: EngineClient,
): Promise<boolean> {
  try {
    const statusRes = await client.dispatch({ method: "syncStatus" });
    return (
      statusRes.kind === "syncStatus" &&
      statusRes.status.lifecycle === "active" &&
      statusRes.status.authenticated
    );
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      message.includes("sync_not_initialized") ||
      message.includes("sync runtime is not initialized")
    ) {
      return false;
    }
    throw error;
  }
}

export async function ensureAuthenticatedEngineSyncSession(
  client: EngineClient,
  apiBaseUrl: string | undefined,
  tearleads: Tearleads,
  signal?: AbortSignal | undefined,
): Promise<void> {
  if (!apiBaseUrl || signal?.aborted) return;
  const apiOrigin = resolveCanonicalApiOrigin(apiBaseUrl);
  const identitySnapshot = tearleads.identity.snapshot;
  const sameSignIn = tearleads.session.captureSignIn();
  const { authToken, userId } = tearleads.session;
  if (!apiOrigin || !authToken || !userId) return;
  const isCurrentAndActive = () =>
    !signal?.aborted &&
    sameSignIn() &&
    tearleads.identity.snapshot === identitySnapshot;
  if (await raceWithAbort(isEngineSyncAuthenticated(client), signal)) {
    return;
  }
  if (!isCurrentAndActive()) {
    return;
  }
  await enqueueClientWorkflow(
    client,
    async () => {
      if (!isCurrentAndActive()) {
        return;
      }
      if (await raceWithAbort(isEngineSyncAuthenticated(client), signal)) {
        return;
      }
      const enrolled = await raceWithAbort(
        client
          .dispatch({
            identityTrustDomain: apiOrigin,
            method: "getDeviceEnrollment",
            userId,
          })
          .catch(() => null),
        signal,
      );
      if (!isCurrentAndActive()) {
        return;
      }
      const enrolledDeviceId =
        enrolled?.kind === "deviceEnrollment" &&
        enrolled.enrollment?.status === "enrolled" &&
        enrolled.enrollment.deviceId.length > 0
          ? enrolled.enrollment.deviceId
          : null;
      const signingFingerprint = tearleads.identity.signingFingerprint;
      const session = { issuedAtMs: Date.now(), token: authToken, userId };
      await client.dispatch({
        config: {
          apiOrigin,
          appKind: DOCUMENTS_APP_KIND,
          deviceId:
            enrolledDeviceId ??
            (signingFingerprint
              ? createDocumentSignerDeviceId(signingFingerprint)
              : "pre-auth-device"),
          userId,
        },
        initialCrawl: false,
        method: "syncStart",
        session,
      });
    },
    signal,
  );
}

async function findExistingLocalRootContainer(client: EngineClient): Promise<{
  readonly containerId: string;
  readonly organizationId: string | null;
} | null> {
  const listed = await client.dispatch({ method: "listContainers" });
  if (listed.kind !== "containers") {
    return null;
  }
  const existingRoot =
    listed.containers.find(
      (container) =>
        container.parentId === null &&
        !container.systemSlot &&
        container.organizationId.length > 0,
    ) ??
    listed.containers.find(
      (container) => container.parentId === null && !container.systemSlot,
    );
  if (!existingRoot) {
    return null;
  }
  return {
    containerId: existingRoot.id,
    organizationId:
      existingRoot.organizationId.length > 0
        ? existingRoot.organizationId
        : null,
  };
}

export async function bootstrapEngineLocalRootContainer(
  client: EngineClient,
  tearleads: Tearleads,
  isCurrent: () => boolean = () => true,
): Promise<string | null> {
  let existingContainerId = tearleads.session.containerId;
  let organizationId = tearleads.session.organizationId;
  if (!existingContainerId && !organizationId) {
    const existingRoot = await findExistingLocalRootContainer(client);
    if (!isCurrent()) {
      return null;
    }
    if (existingRoot) {
      existingContainerId = existingRoot.containerId;
      if (existingRoot.organizationId) {
        organizationId = existingRoot.organizationId;
      }
    }
  }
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
  const { containerId, created } = result.result;
  if (created) {
    tearleads.log("Root container created");
  }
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

export function clearEngineSessionAuth(
  session: Tearleads["session"],
  options: {
    readonly preservePendingInitialSignIn?: boolean | undefined;
    readonly signInRefusal?: "device_removed" | null | undefined;
  } = {},
): void {
  const signInRefusal = options.signInRefusal ?? null;
  const preserve =
    signInRefusal === null && options.preservePendingInitialSignIn === true;
  session.setContext({
    authToken: null,
    isAuthenticated: false,
    isRoot: false,
    pendingInitialSignIn: preserve ? session.pendingInitialSignIn : false,
    signInRefusal,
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
