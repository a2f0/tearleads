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
import { bytesToBase64 } from "@tearleads/encoding";
import {
  applyAuthenticatedEngineSession,
  buildRootKeysFromIdentity,
  mapDeviceDescriptorInput,
  mapSessionTwoFactorInput,
  readEngineBoundUserId,
  recordEngineIdentityAccountBinding,
  translateEngineAuthError,
} from "./engineAuthSessionHelpers";
import { resolveCanonicalApiOrigin } from "./engineLiveSyncCredentials";
import {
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

type EngineLoginKeyResolution =
  | { readonly mode: "enrolled"; readonly userId: string | null }
  | { readonly mode: "root"; readonly userId: string | null }
  | { readonly mode: "refused" };

async function resolveBoundUserIdStrictly(
  client: EngineClient,
  identityTrustDomain: string,
  tearleads: Tearleads,
): Promise<
  { readonly ok: true; readonly userId: string | null } | { readonly ok: false }
> {
  const existingUserId = tearleads.session.userId;
  const signingFingerprint = tearleads.identity.signingFingerprint;
  if (existingUserId || !signingFingerprint) {
    return { ok: true, userId: existingUserId };
  }
  try {
    const res = await client.dispatch({
      identityTrustDomain,
      method: "getBoundUserId",
      signingKeyFingerprint: signingFingerprint,
    });
    return res.kind === "boundUserId"
      ? { ok: true, userId: res.userId }
      : { ok: false };
  } catch {
    return { ok: false };
  }
}

async function resolveDeviceEnrollmentMode(
  client: EngineClient,
  identityTrustDomain: string,
  userId: string,
): Promise<EngineLoginKeyResolution> {
  try {
    const enrolled = await client.dispatch({
      identityTrustDomain,
      method: "getDeviceEnrollment",
      userId,
    });
    if (enrolled.kind !== "deviceEnrollment") return { mode: "refused" };
    if (enrolled.enrollment?.status === "removed") return { mode: "refused" };
    return enrolled.enrollment?.status === "enrolled"
      ? { mode: "enrolled", userId }
      : { mode: "root", userId };
  } catch {
    return { mode: "refused" };
  }
}

/**
 * Resolves whether engine login must use the enrolled device key, may use the
 * root key, or must fail closed — matching `installDeviceHooks.ts` /
 * `sessionDeviceSignIn.ts` (#3580). A missing trust domain, an unreachable
 * binding/enrollment lookup, or a `removed` enrollment NEVER falls back to
 * signing with the root key.
 */
async function resolveEngineLoginKey(
  client: EngineClient,
  apiBaseUrl: string,
  tearleads: Tearleads,
  hasRegistrationChallenge: boolean,
): Promise<EngineLoginKeyResolution> {
  const { signingKeyPair } = tearleads.identity;
  if (hasRegistrationChallenge) {
    return signingKeyPair
      ? { mode: "root", userId: tearleads.session.userId }
      : { mode: "refused" };
  }
  const identityTrustDomain = resolveCanonicalApiOrigin(apiBaseUrl);
  if (!identityTrustDomain) return { mode: "refused" };

  const bound = await resolveBoundUserIdStrictly(
    client,
    identityTrustDomain,
    tearleads,
  );
  if (!bound.ok) return { mode: "refused" };
  if (!signingKeyPair) return { mode: "enrolled", userId: bound.userId };
  if (!bound.userId) return { mode: "root", userId: null };
  return resolveDeviceEnrollmentMode(client, identityTrustDomain, bound.userId);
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
  const { signingFingerprint, signingKeyPair } = identitySnapshot;
  const keyResolution = await resolveEngineLoginKey(
    client,
    apiBaseUrl,
    tearleads,
    Boolean(options.challengeHex),
  );
  if (
    keyResolution.mode === "refused" ||
    !sameSignIn() ||
    tearleads.identity.snapshot !== identitySnapshot
  ) {
    return false;
  }

  let data: Readonly<Record<string, unknown>> | null;
  try {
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
    translateEngineAuthError(error);
  }
  if (
    !data ||
    !sameSignIn() ||
    tearleads.identity.snapshot !== identitySnapshot
  ) {
    return false;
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

export async function logoutRemoteViaEngine(
  client: EngineClient,
  tearleads: Tearleads,
  onAfterLocalLogout?: (current: () => boolean) => Promise<void>,
  timeoutMs = 5_000,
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

export async function registerViaEngine(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string,
  input: {
    readonly acceptedLegalTermsVersion: string;
    readonly deviceDescriptor: UserDeviceDescriptor;
    readonly organizationProfileName?: string | undefined;
    readonly rosterProfileNickname?: string | undefined;
  },
): Promise<EngineRegisterOutcome> {
  const identitySnapshot = tearleads.identity.snapshot;
  const sameSignIn = tearleads.session.captureSignIn();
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
  const rootContainerId = tearleads.session.containerId;
  const deviceDescriptor = mapDeviceDescriptorInput(input.deviceDescriptor);
  const data = await runEngineRemoteAuthWorkflow(client, {
    acceptedLegalTermsVersion: input.acceptedLegalTermsVersion,
    ...(deviceDescriptor ? { deviceDescriptor } : {}),
    operation: "register",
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
  });

  if (!sameSignIn() || tearleads.identity.snapshot !== identitySnapshot) {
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
): Promise<UserSession[]> {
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
): Promise<boolean> {
  const data = await runEngineRemoteAuthWorkflow(client, {
    operation: "revokeSession",
    sessionId,
  });
  return readRecordField(data, "revoked") === true;
}
