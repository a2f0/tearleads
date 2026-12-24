import type { UserDeviceDescriptor } from "@tearleads/crypto";
import { KeyingVerificationError } from "@tearleads/crypto";
import type { SessionTwoFactorCode, UserSession } from "../../client";
import type { SessionSignInRefusal } from "../../client/session/sessionTypes";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { LegalTermsOutdatedError } from "../../workflows/registration/legalTermsOutdatedError";
import {
  generateEngineClaimToken,
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteAuthWorkflow,
} from "../engineRemoteWorkflow";
import type { ProvisionedSystemContainerSpec } from "../org/defaultProvisionedSystemContainers";
import { DEFAULT_PROVISIONED_SYSTEM_CONTAINERS } from "../org/defaultProvisionedSystemContainers";
import {
  dispatchEngineLoginWorkflow,
  resolveEngineLoginKey,
  settleEngineSignIn,
  signInRefusalOf,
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
  refuseIfKeptOffline,
  rethrowKnownEngineLoginError,
} from "./engineAuthSessionHelpers";
import {
  finalizeLocalEngineLogout,
  performRemoteEngineLogout,
  type RemoteEngineLogoutOutcome,
  trackSubsequentAuthenticatedSignIn,
} from "./engineDeviceLogout";
import { engineLocalRootContainerId } from "./engineSessionRoot";

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function failEngineLogin(
  tearleads: Tearleads,
  signInRefusal: SessionSignInRefusal = null,
): false {
  clearEngineSessionAuth(tearleads.session, {
    preservePendingInitialSignIn: true,
    signInRefusal,
  });
  tearleads.log("Authentication failed");
  return false;
}

async function finalizeEngineLogin(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string,
  signedIn: Readonly<Record<string, unknown>>,
  isRootMode: boolean,
  isCurrent: () => boolean,
): Promise<boolean> {
  let data = signedIn;
  if (isRootMode || tearleads.identity.signingKeyPair !== null) {
    const settled = await settleEngineSignIn({
      apiBaseUrl,
      client,
      data,
      identitySnapshot: tearleads.identity.snapshot,
      isCurrent,
      tearleads,
    });
    if (!isCurrent()) return false;
    if (!settled.ok) return failEngineLogin(tearleads, settled.signInRefusal);
    data = settled.data;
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
    /**
     * A person asked to use this install with the account again, so one that has
     * no device keys for it may add itself. Without it, that is refused.
     */
    readonly addDevice?: boolean | undefined;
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
    options,
  );
  if (!isCurrent()) {
    return false;
  }
  if (keyResolution.mode === "refused") {
    return failEngineLogin(tearleads, keyResolution.reason);
  }

  tearleads.log(
    options.challengeHex
      ? "Authenticating with challenge..."
      : "Authenticating...",
  );
  let data: Readonly<Record<string, unknown>> | null;
  try {
    refuseIfKeptOffline(tearleads, "login");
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
    return failEngineLogin(
      tearleads,
      signInRefusalOf(error, keyResolution.mode),
    );
  }
  if (!isCurrent()) {
    return false;
  }
  if (!data) {
    return failEngineLogin(tearleads);
  }
  return finalizeEngineLogin(
    client,
    tearleads,
    apiBaseUrl,
    data,
    keyResolution.mode === "root",
    isCurrent,
  );
}

export interface LogoutRemoteViaEngineOptions {
  /**
   * Called whenever `revokeCurrentDevice` was requested and removing this
   * device from the account's device chain could not be confirmed (failed,
   * timed out, skipped, or offline).
   */
  readonly onDeviceRevokeNotConfirmed?: (() => void) | undefined;
  /**
   * When `true` (a paired or recovered install whose log out wipes its device
   * key), revoke this device's own entry on the account's device chain before
   * wiping local data so no orphaned entry stays in the Devices list.
   */
  readonly revokeCurrentDevice?: boolean | undefined;
}

const DEFAULT_LOGOUT_TIMEOUT_MS = 5_000;
export const DEFAULT_REVOKE_LOGOUT_TIMEOUT_MS = 10_000;

export async function logoutRemoteViaEngine(
  client: EngineClient,
  tearleads: Tearleads,
  onAfterLocalLogout?: (current: () => boolean) => Promise<void>,
  timeoutMs?: number,
  apiBaseUrl?: string,
  options?: LogoutRemoteViaEngineOptions,
): Promise<boolean> {
  const revokeCurrentDevice = options?.revokeCurrentDevice === true;
  const effectiveTimeoutMs =
    timeoutMs ??
    (revokeCurrentDevice
      ? DEFAULT_REVOKE_LOGOUT_TIMEOUT_MS
      : DEFAULT_LOGOUT_TIMEOUT_MS);
  const identitySnapshot = tearleads.identity.snapshot;
  const sameSignIn = tearleads.session.captureSignIn();
  const hadAuthToken = Boolean(tearleads.session.authToken);
  const subsequentSignIn = trackSubsequentAuthenticatedSignIn(
    tearleads,
    sameSignIn,
  );
  let remoteOutcome: RemoteEngineLogoutOutcome = {
    revoke: revokeCurrentDevice ? "unconfirmed" : "not_requested",
    session: hadAuthToken ? "unconfirmed" : "ended",
  };
  try {
    if (hadAuthToken) {
      remoteOutcome = await performRemoteEngineLogout({
        apiBaseUrl,
        client,
        revokeCurrentDevice,
        tearleads,
        timeoutMs: effectiveTimeoutMs,
      });
    }
  } finally {
    subsequentSignIn.stop();
    await finalizeLocalEngineLogout({
      identitySnapshot,
      notifyDeviceRevokeNotConfirmed: remoteOutcome.revoke === "unconfirmed",
      onAfterLocalLogout,
      onDeviceRevokeNotConfirmed: options?.onDeviceRevokeNotConfirmed,
      sameSignIn,
      subsequentSignInOccurred: subsequentSignIn.occurred(),
      tearleads,
    });
  }
  return remoteOutcome.session === "ended";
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
  const loginChallenge = readNonEmptyString(
    readRecordField(data, "loginChallenge"),
  );
  if (!userId || !loginChallenge) {
    return null;
  }
  tearleads.session.setContext({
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
  readonly deviceDescriptor?: UserDeviceDescriptor | null | undefined;
  readonly organizationProfileName?: string | undefined;
  readonly rosterProfileNickname?: string | undefined;
  readonly systemContainers?:
    | ReadonlyArray<ProvisionedSystemContainerSpec>
    | undefined;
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
    systemContainers: (
      input.systemContainers ?? DEFAULT_PROVISIONED_SYSTEM_CONTAINERS
    ).map((spec) => ({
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
    refuseIfKeptOffline(tearleads, "register");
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
        engineLocalRootContainerId(tearleads),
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
