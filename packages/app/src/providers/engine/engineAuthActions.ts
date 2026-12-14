import { PROVISIONED_SYSTEM_CONTAINER_SPECS } from "@tearleads/app-domain/stores/systemContainers";
import {
  type EngineClient,
  LegalTermsOutdatedError,
  type SessionTwoFactorCode,
  type Tearleads,
  type UserDeviceDescriptor,
  type UserSession,
} from "@tearleads/client-sdk";
import type { EngineRemoteTwoFactorInput } from "@tearleads/core/engine-wasm";
import { KeyingVerificationError } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  ensureRootLoginDeviceEnrolled,
  resolveEngineLoginKey,
} from "./engineAuthLoginHelpers";
import {
  applyAuthenticatedEngineSession,
  buildRootKeysFromIdentity,
  clearEngineSessionAuth,
  ensureAuthenticatedEngineSyncSession,
  ensureUnauthenticatedEngineSyncActive,
  mapDeviceDescriptorInput,
  mapSessionTwoFactorInput,
  readEngineBoundUserId,
  recordEngineIdentityAccountBinding,
  rethrowKnownEngineLoginError,
} from "./engineAuthSessionHelpers";
import {
  EngineRemoteWorkflowError,
  generateEngineClaimToken,
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteAuthWorkflow,
} from "./engineRemoteWorkflow";

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

async function dispatchEngineLoginWorkflow(input: {
  readonly challengeHex: string | undefined;
  readonly claimToken: string;
  readonly client: EngineClient;
  readonly signingFingerprint: string | null;
  readonly signingKeyPair: Tearleads["identity"]["signingKeyPair"];
  readonly twoFactor: EngineRemoteTwoFactorInput | undefined;
  readonly twoFactorDeviceToken: string | null;
  readonly useEnrolled: boolean;
  readonly userId: string | null;
}): Promise<Readonly<Record<string, unknown>> | null> {
  const shared = {
    ...(input.challengeHex ? { challengeHex: input.challengeHex } : {}),
    claimToken: input.claimToken,
    installSession: true,
    operation: "login" as const,
    ...(input.twoFactor ? { twoFactor: input.twoFactor } : {}),
    ...(input.twoFactorDeviceToken
      ? { twoFactorDeviceToken: input.twoFactorDeviceToken }
      : {}),
    ...(input.userId ? { userId: input.userId } : {}),
  };
  if (input.useEnrolled) {
    return runEngineRemoteAuthWorkflow(input.client, {
      ...shared,
      ...(input.signingFingerprint
        ? { rootSigningKeyFingerprint: input.signingFingerprint }
        : {}),
      useEnrolledDeviceKey: true,
    });
  }
  if (!input.signingKeyPair) {
    return null;
  }
  return runEngineRemoteAuthWorkflow(input.client, {
    ...shared,
    signingPublicKeyBase64: bytesToBase64(
      input.signingKeyPair.signingPublicKey,
    ),
    signingSecretKeyBase64: bytesToBase64(
      input.signingKeyPair.signingPrivateKey,
    ),
    useEnrolledDeviceKey: false,
  });
}

function failEngineLogin(tearleads: Tearleads, removed: boolean): false {
  clearEngineSessionAuth(tearleads.session, {
    preservePendingInitialSignIn: !removed,
    signInRefusal: removed ? "device_removed" : null,
  });
  tearleads.log("Authentication failed");
  return false;
}

async function finalizeEngineLogin(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string,
  signingFingerprint: string | null,
  data: Readonly<Record<string, unknown>>,
  isRootMode: boolean,
  isCurrent: () => boolean,
): Promise<boolean> {
  if (isRootMode) {
    await ensureRootLoginDeviceEnrolled({
      apiBaseUrl,
      client,
      data,
      signingFingerprint,
      tearleads,
    }).catch((error: unknown) => {
      tearleads.logError("Failed to enroll device after engine login", error);
    });
    if (!isCurrent()) return false;
  }
  const applied = applyAuthenticatedEngineSession(tearleads, data);
  const resolvedUserId = readNonEmptyString(readRecordField(data, "userId"));
  if (applied && resolvedUserId) {
    await recordEngineIdentityAccountBinding(
      client,
      apiBaseUrl,
      tearleads,
      resolvedUserId,
    ).catch(() => undefined);
  }
  return applied;
}

export async function loginViaEngine(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string,
  options: {
    readonly challengeHex?: string | undefined;
    readonly twoFactor?: SessionTwoFactorCode | undefined;
  } = {},
): Promise<boolean> {
  const identitySnapshot = tearleads.identity.snapshot;
  const sameSignIn = tearleads.session.captureSignIn();
  const isCurrent = () =>
    sameSignIn() && tearleads.identity.snapshot === identitySnapshot;
  const { signingFingerprint, signingKeyPair } = identitySnapshot;
  const keyResolution = await resolveEngineLoginKey(
    client,
    apiBaseUrl,
    tearleads,
    Boolean(options.challengeHex),
  );
  if (!isCurrent()) {
    return false;
  }
  if (keyResolution.mode === "refused") {
    return failEngineLogin(
      tearleads,
      keyResolution.reason === "device_removed",
    );
  }

  tearleads.log(
    options.challengeHex
      ? "Authenticating with challenge..."
      : "Authenticating...",
  );
  let data: Readonly<Record<string, unknown>> | null;
  try {
    await ensureUnauthenticatedEngineSyncActive(
      client,
      apiBaseUrl,
      signingFingerprint,
    );
    data = await dispatchEngineLoginWorkflow({
      challengeHex: options.challengeHex,
      claimToken: generateEngineClaimToken(),
      client,
      signingFingerprint,
      signingKeyPair,
      twoFactor: mapSessionTwoFactorInput(options.twoFactor),
      twoFactorDeviceToken: tearleads.session.snapshot.twoFactorDeviceToken,
      useEnrolled: keyResolution.mode === "enrolled",
      userId: keyResolution.userId,
    });
  } catch (error: unknown) {
    rethrowKnownEngineLoginError(error);
    if (!isCurrent()) {
      return false;
    }
    const removed =
      error instanceof EngineRemoteWorkflowError &&
      error.errorCode === "device_removed";
    return failEngineLogin(tearleads, removed);
  }
  if (!isCurrent()) {
    return false;
  }
  if (!data) {
    return failEngineLogin(tearleads, false);
  }
  return finalizeEngineLogin(
    client,
    tearleads,
    apiBaseUrl,
    signingFingerprint,
    data,
    keyResolution.mode === "root",
    isCurrent,
  );
}

export async function logoutRemoteViaEngine(
  client: EngineClient,
  tearleads: Tearleads,
  onAfterLocalLogout?: (current: () => boolean) => Promise<void>,
  timeoutMs = 5_000,
  apiBaseUrl?: string,
): Promise<boolean> {
  const identitySnapshot = tearleads.identity.snapshot;
  const sameSignIn = tearleads.session.captureSignIn();
  const hadAuthToken = Boolean(tearleads.session.authToken);
  let remoteSucceeded = !hadAuthToken;
  let wallClockTimer: ReturnType<typeof setTimeout> | null = null;
  try {
    if (hadAuthToken) {
      // Bound wall-clock logout wait *before* entering the per-client workflow
      // queue so a slow or hung head-of-line request (30s default timeout)
      // never traps the user signed in locally.
      const controller = new AbortController();
      wallClockTimer = setTimeout(() => controller.abort(), timeoutMs);
      await ensureAuthenticatedEngineSyncSession(client, apiBaseUrl, tearleads);
      await runEngineRemoteAuthWorkflow(
        client,
        { operation: "logout" },
        { signal: controller.signal, timeoutMs },
      );
      remoteSucceeded = true;
    }
  } catch {
    remoteSucceeded = false;
  } finally {
    if (wallClockTimer !== null) clearTimeout(wallClockTimer);
    const sameIdentity = () => tearleads.identity.snapshot === identitySnapshot;
    const clearedHere = sameIdentity() && sameSignIn();
    if (clearedHere) {
      tearleads.session.logout();
    }
    // Capture post-logout sign-in generation so a later sign-in or logout
    // supersedes this cleanup, while staying true after return for
    // `runConfirmedLogout`'s post-logout status reporting.
    const samePostLogout = tearleads.session.captureSignIn();
    const current = () =>
      sameIdentity() && !tearleads.session.isAuthenticated && samePostLogout();
    if (clearedHere && current() && onAfterLocalLogout) {
      await onAfterLocalLogout(current);
    }
  }
  return remoteSucceeded;
}

export type EngineRegisterOutcome =
  | { readonly challenge: string }
  | { readonly status: "duplicate-signing-key" }
  | { readonly status: "identity-already-bound"; readonly userId: string }
  | null;

async function checkLocallyBoundRegistration(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string,
  identitySnapshot: Tearleads["identity"]["snapshot"],
  sameSignIn: () => boolean,
): Promise<
  | { readonly kind: "bound"; readonly userId: string }
  | { readonly kind: "stale" }
  | { readonly kind: "unbound" }
> {
  const signingFingerprint = tearleads.identity.signingFingerprint;
  if (!signingFingerprint) {
    return { kind: "unbound" };
  }
  const existingBoundUserId = await readEngineBoundUserId(
    client,
    apiBaseUrl,
    signingFingerprint,
  );
  if (!sameSignIn() || tearleads.identity.snapshot !== identitySnapshot) {
    return { kind: "stale" };
  }
  return existingBoundUserId
    ? { kind: "bound", userId: existingBoundUserId }
    : { kind: "unbound" };
}

async function applyRegisteredEngineOutcome(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string,
  identitySnapshot: Tearleads["identity"]["snapshot"],
  acceptedLegalTermsVersion: string,
  data: Readonly<Record<string, unknown>>,
): Promise<EngineRegisterOutcome> {
  const outcome = readNonEmptyString(readRecordField(data, "outcome"));
  if (outcome === "legal_terms_outdated") {
    throw new LegalTermsOutdatedError(
      readNonEmptyString(readRecordField(data, "acceptedVersion")) ??
        acceptedLegalTermsVersion,
    );
  }
  if (outcome === "duplicate_signing_key") {
    return { status: "duplicate-signing-key" };
  }
  if (outcome !== "registered") {
    return null;
  }
  const userId = readNonEmptyString(readRecordField(data, "userId"));
  const organizationId = readNonEmptyString(
    readRecordField(data, "organizationId"),
  );
  const registeredRootId = readNonEmptyString(
    readRecordField(data, "rootContainerId"),
  );
  const loginChallenge = readNonEmptyString(
    readRecordField(data, "loginChallenge"),
  );
  if (!userId || !loginChallenge) {
    return null;
  }
  tearleads.session.setContext({
    containerId: registeredRootId ?? tearleads.session.containerId,
    defaultOrganizationId: organizationId,
    organizationId,
    pendingInitialSignIn: true,
    userId,
  });
  if (tearleads.identity.snapshot === identitySnapshot) {
    await recordEngineIdentityAccountBinding(
      client,
      apiBaseUrl,
      tearleads,
      userId,
    ).catch(() => undefined);
  }
  return { challenge: loginChallenge };
}

interface EngineRegisterInput {
  readonly acceptedLegalTermsVersion: string;
  readonly deviceDescriptor: UserDeviceDescriptor;
  readonly organizationProfileName?: string | undefined;
  readonly rosterProfileNickname?: string | undefined;
}

function buildRegisterWorkflowRequest(
  input: EngineRegisterInput,
  rootKeys: NonNullable<ReturnType<typeof buildRootKeysFromIdentity>>,
  rootContainerId: string | null,
): Parameters<typeof runEngineRemoteAuthWorkflow>[1] {
  const deviceDescriptor = mapDeviceDescriptorInput(input.deviceDescriptor);
  return {
    acceptedLegalTermsVersion: input.acceptedLegalTermsVersion,
    ...(deviceDescriptor ? { deviceDescriptor } : {}),
    operation: "register" as const,
    ...(input.organizationProfileName
      ? { organizationProfileName: input.organizationProfileName }
      : {}),
    ...(rootContainerId ? { rootContainerId } : {}),
    rootKeys,
    ...(input.rosterProfileNickname
      ? { rosterProfileNickname: input.rosterProfileNickname }
      : {}),
    systemContainers: PROVISIONED_SYSTEM_CONTAINER_SPECS.map((spec) => ({
      ...(spec.icon ? { icon: spec.icon } : {}),
      name: spec.name,
      slotNamespace: spec.slotNamespace,
    })),
  };
}

export async function registerViaEngine(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string,
  input: EngineRegisterInput,
): Promise<EngineRegisterOutcome> {
  const identitySnapshot = tearleads.identity.snapshot;
  const sameSignIn = tearleads.session.captureSignIn();
  const isCurrent = () =>
    sameSignIn() && tearleads.identity.snapshot === identitySnapshot;
  const rootKeys = buildRootKeysFromIdentity(tearleads.identity);
  if (!rootKeys) {
    return null;
  }
  const bindingCheck = await checkLocallyBoundRegistration(
    client,
    tearleads,
    apiBaseUrl,
    identitySnapshot,
    sameSignIn,
  );
  if (bindingCheck.kind === "stale") {
    return null;
  }
  if (bindingCheck.kind === "bound") {
    return { status: "identity-already-bound", userId: bindingCheck.userId };
  }
  let data: Readonly<Record<string, unknown>>;
  try {
    await ensureUnauthenticatedEngineSyncActive(
      client,
      apiBaseUrl,
      identitySnapshot.signingFingerprint,
    );
    data = await runEngineRemoteAuthWorkflow(
      client,
      buildRegisterWorkflowRequest(
        input,
        rootKeys,
        tearleads.session.containerId,
      ),
    );
  } catch (error: unknown) {
    if (
      error instanceof LegalTermsOutdatedError ||
      error instanceof KeyingVerificationError
    ) {
      throw error;
    }
    if (!isCurrent()) {
      return null;
    }
    tearleads.logError("Identity registration failed", error);
    return null;
  }

  if (!isCurrent()) {
    return null;
  }
  return applyRegisteredEngineOutcome(
    client,
    tearleads,
    apiBaseUrl,
    identitySnapshot,
    input.acceptedLegalTermsVersion,
    data,
  );
}

export async function listEngineSessions(
  client: EngineClient,
  apiBaseUrl?: string,
  tearleads?: Tearleads,
): Promise<UserSession[]> {
  if (tearleads) {
    await ensureAuthenticatedEngineSyncSession(client, apiBaseUrl, tearleads);
  }
  const data = await runEngineRemoteAuthWorkflow(client, {
    operation: "listSessions",
  });
  const sessionsField = readRecordField(data, "sessions");
  const raw: unknown[] = Array.isArray(sessionsField) ? sessionsField : [];
  const sessions: UserSession[] = [];
  for (const entry of raw) {
    if (!isPlainRecord(entry)) continue;
    const id = readNonEmptyString(readRecordField(entry, "id"));
    if (!id) continue;
    sessions.push({
      createdAt: readNonEmptyString(readRecordField(entry, "createdAt")) ?? "",
      deviceId: readNonEmptyString(readRecordField(entry, "deviceId")),
      id,
      ipAddresses: asStringArray(readRecordField(entry, "ipAddresses")),
      isCurrent: readRecordField(entry, "isCurrent") === true,
      lastActiveAt:
        readNonEmptyString(readRecordField(entry, "lastActiveAt")) ?? "",
      lastActiveIp: readNonEmptyString(readRecordField(entry, "lastActiveIp")),
      signingKeyFingerprint:
        readNonEmptyString(readRecordField(entry, "signingKeyFingerprint")) ??
        "",
    });
  }
  return sessions;
}

export async function revokeEngineSession(
  client: EngineClient,
  sessionId: string,
  apiBaseUrl?: string,
  tearleads?: Tearleads,
): Promise<boolean> {
  if (tearleads) {
    await ensureAuthenticatedEngineSyncSession(client, apiBaseUrl, tearleads);
  }
  const data = await runEngineRemoteAuthWorkflow(client, {
    operation: "revokeSession",
    sessionId,
  });
  return readRecordField(data, "revoked") === true;
}
