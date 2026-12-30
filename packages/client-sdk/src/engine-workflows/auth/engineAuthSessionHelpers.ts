import {
  AccountDeletedError,
  TwoFactorLoginError,
  type TwoFactorLoginErrorCode,
} from "@tearleads/api-client";
import type {
  EngineRemoteDeviceDescriptorInput,
  EngineRemoteTwoFactorInput,
} from "@tearleads/core/engine-wasm";
import type { UserDeviceDescriptor } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type { SessionTwoFactorCode } from "../../client";
import { sessionRootsContext } from "../../client/session/sessionRootAuthority";
import type { SessionSignInRefusal } from "../../client/session/sessionTypes";
import {
  createDocumentSignerDeviceId,
  DOCUMENTS_APP_KIND,
} from "../../data/documents/documentConstants";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { raceWithAbort } from "../engineClientQueue";
import { runEngineSyncStart } from "../engineForegroundWork";
import { resolveCanonicalApiOrigin } from "../engineLiveSyncCredentials";
import {
  EngineRemoteWorkflowError,
  readNonEmptyString,
  readRecordField,
} from "../engineRemoteWorkflow";

const TWO_FACTOR_LOGIN_CODE_MAP: ReadonlyMap<string, TwoFactorLoginErrorCode> =
  new Map<string, TwoFactorLoginErrorCode>([
    ["two_factor_invalid", "two_factor_invalid"],
    ["two_factor_locked", "two_factor_locked"],
    ["two_factor_required", "two_factor_required"],
  ]);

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

/**
 * Refuses what always needs the server while the user keeps the app offline. The error
 * reads like the one of a request that finds no network.
 */
export function refuseIfKeptOffline(
  { network }: Pick<Tearleads, "network">,
  operation: string,
): void {
  if (network.mode !== "offline") return;
  throw new EngineRemoteWorkflowError(
    "network request failed: the app is set to stay offline",
    { operation },
  );
}

export function rethrowKnownEngineLoginError(error: unknown): void {
  if (error instanceof EngineRemoteWorkflowError) {
    const twoFactorCode = error.errorCode
      ? TWO_FACTOR_LOGIN_CODE_MAP.get(error.errorCode)
      : undefined;
    if (twoFactorCode) {
      throw new TwoFactorLoginError(twoFactorCode);
    }
    if (error.errorCode === "account_deleted") {
      throw new AccountDeletedError(error.message);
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

/** Sign-ins that were left, and that the engine may not have ended yet. */
const endingSignIns = new WeakMap<EngineClient, Promise<unknown>>();

/** Ends the engine's sign-in. What needs the engine next waits for that. */
export function endEngineSignIn(client: EngineClient): void {
  const prev = endingSignIns.get(client);
  const ending = prev
    ? prev
        .then(() =>
          client.dispatch({ method: "syncLogout", revokeSession: false }),
        )
        .catch(() => undefined)
    : client
        .dispatch({ method: "syncLogout", revokeSession: false })
        .catch(() => undefined);
  endingSignIns.set(client, ending);
}

async function waitForEndedSignIns(
  client: EngineClient,
  signal?: AbortSignal | undefined,
): Promise<void> {
  while (true) {
    const ending = endingSignIns.get(client);
    if (!ending) return;
    await raceWithAbort(ending, signal);
    if (endingSignIns.get(client) === ending) {
      endingSignIns.delete(client);
      return;
    }
  }
}

function buildAuthSyncStartConfig(input: {
  readonly apiOrigin: string;
  readonly deviceId: string;
  readonly transparencyTrustManifestJson?: string | undefined;
  readonly userId: string;
}) {
  return {
    apiOrigin: input.apiOrigin,
    appKind: DOCUMENTS_APP_KIND,
    deviceId: input.deviceId,
    ...(input.transparencyTrustManifestJson !== undefined
      ? { transparencyTrustManifestJson: input.transparencyTrustManifestJson }
      : {}),
    userId: input.userId,
  };
}

export async function ensureUnauthenticatedEngineSyncActive(
  client: EngineClient,
  apiBaseUrl: string,
  signingFingerprint: string | null,
  transparencyTrustManifestJson?: string | undefined,
): Promise<void> {
  const apiOrigin = resolveCanonicalApiOrigin(apiBaseUrl);
  if (!apiOrigin) {
    return;
  }
  await waitForEndedSignIns(client);
  if (await isEngineSyncActive(client)) {
    return;
  }
  await runEngineSyncStart(client, async () => {
    if (await isEngineSyncActive(client)) {
      return;
    }
    await client.dispatch({
      config: buildAuthSyncStartConfig({
        apiOrigin,
        deviceId: signingFingerprint
          ? createDocumentSignerDeviceId(signingFingerprint)
          : "pre-auth-device",
        transparencyTrustManifestJson,
        userId: signingFingerprint
          ? `pre-auth-${signingFingerprint.slice(0, 12)}`
          : "pre-auth-user",
      }),
      initialCrawl: false,
      method: "syncStart",
    });
  });
}

export async function isEngineSyncAuthenticated(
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
  transparencyTrustManifestJson?: string | undefined,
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
  await waitForEndedSignIns(client, signal);
  if (!isCurrentAndActive()) {
    return;
  }
  if (await raceWithAbort(isEngineSyncAuthenticated(client), signal)) {
    return;
  }
  if (!isCurrentAndActive()) {
    return;
  }
  await runEngineSyncStart(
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
        config: buildAuthSyncStartConfig({
          apiOrigin,
          deviceId:
            enrolledDeviceId ??
            (signingFingerprint
              ? createDocumentSignerDeviceId(signingFingerprint)
              : "pre-auth-device"),
          transparencyTrustManifestJson,
          userId,
        }),
        initialCrawl: false,
        method: "syncStart",
        // Live sync says so once the network is back.
        ...(tearleads.network.online ? {} : { online: false }),
        session,
      });
    },
    signal,
  );
}

/**
 * Finds or makes the root of this device that belongs to no organization yet.
 * The engine folds it into the account's root once that one is verified.
 */
export async function bootstrapEngineLocalRootContainer(
  client: EngineClient,
  tearleads: Tearleads,
  isCurrent: () => boolean = () => true,
): Promise<string | null> {
  const { signingFingerprint } = tearleads.identity;
  const result = await client.dispatch({
    method: "bootstrapLocalRootContainer",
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
  if (signingFingerprint) {
    tearleads.session.setContext(
      sessionRootsContext(tearleads.session.snapshot, {
        localRoot: { containerId, signingFingerprint },
      }),
    );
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
    readonly signInRefusal?: SessionSignInRefusal | undefined;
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
  const isRoot = readRecordField(data, "isRoot") === true;
  const twoFactorDeviceToken = readNonEmptyString(
    readRecordField(data, "twoFactorDeviceToken"),
  );
  const previous = tearleads.session.snapshot;
  tearleads.session.setContext({
    authToken: token,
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
