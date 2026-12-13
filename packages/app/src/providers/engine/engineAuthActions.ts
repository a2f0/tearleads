import { PROVISIONED_SYSTEM_CONTAINER_SPECS } from "@tearleads/app-domain/stores/systemContainers";
import {
  type EngineClient,
  LegalTermsOutdatedError,
  type SessionTwoFactorCode,
  type Tearleads,
  TwoFactorLoginError,
  type TwoFactorLoginErrorCode,
  type UserDeviceDescriptor,
  type UserSession,
} from "@tearleads/client-sdk";
import type {
  EngineRemoteDeviceDescriptorInput,
  EngineRemoteRootKeysInput,
  EngineRemoteTwoFactorInput,
} from "@tearleads/core/engine-wasm";
import { bytesToBase64 } from "@tearleads/encoding";
import { resolveCanonicalApiOrigin } from "./engineLiveSyncCredentials";
import {
  EngineRemoteWorkflowError,
  generateEngineClaimToken,
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteAuthWorkflow,
} from "./engineRemoteWorkflow";

const TWO_FACTOR_LOGIN_CODE_MAP: ReadonlyMap<string, TwoFactorLoginErrorCode> =
  new Map<string, TwoFactorLoginErrorCode>([
    ["two_factor_invalid", "two_factor_invalid"],
    ["two_factor_locked", "two_factor_locked"],
    ["two_factor_required", "two_factor_required"],
  ]);

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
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
      previous.organizationId ??
      organizationId ??
      previous.defaultOrganizationId,
    pendingInitialSignIn: false,
    ...(twoFactorDeviceToken !== null ? { twoFactorDeviceToken } : {}),
    userId,
  });
  return true;
}

async function shouldUseEnrolledDeviceKeyForLogin(
  client: EngineClient,
  apiBaseUrl: string,
  tearleads: Tearleads,
): Promise<{ readonly useEnrolled: boolean; readonly userId: string | null }> {
  const { signingFingerprint, signingKeyPair } = tearleads.identity;
  const identityTrustDomain = resolveCanonicalApiOrigin(apiBaseUrl);
  let userId = tearleads.session.userId;
  if (!userId && signingFingerprint && identityTrustDomain) {
    userId = await readEngineBoundUserId(
      client,
      apiBaseUrl,
      signingFingerprint,
    );
  }
  if (!signingKeyPair) {
    return { useEnrolled: true, userId };
  }
  if (userId && identityTrustDomain) {
    const enrolled = await client.dispatch({
      identityTrustDomain,
      method: "getDeviceEnrollment",
      userId,
    });
    if (
      enrolled.kind === "deviceEnrollment" &&
      enrolled.enrollment?.status === "enrolled"
    ) {
      return { useEnrolled: true, userId };
    }
  }
  return { useEnrolled: false, userId };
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
  const { useEnrolled, userId } = await shouldUseEnrolledDeviceKeyForLogin(
    client,
    apiBaseUrl,
    tearleads,
  );
  if (!sameSignIn() || tearleads.identity.snapshot !== identitySnapshot) {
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
      useEnrolled,
      userId,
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
): Promise<boolean> {
  const signingFingerprint = tearleads.identity.signingFingerprint;
  let stillActive = true;
  const current = () =>
    stillActive && tearleads.identity.signingFingerprint === signingFingerprint;
  let remoteSucceeded = false;
  try {
    // Bound remote logout revoke so a slow or hung network never traps the
    // user signed in locally for the default 30s workflow timeout.
    await runEngineRemoteAuthWorkflow(
      client,
      { operation: "logout" },
      { timeoutMs: 5_000 },
    );
    remoteSucceeded = true;
  } catch {
    remoteSucceeded = false;
  } finally {
    tearleads.session.logout();
    if (onAfterLocalLogout && current()) {
      await onAfterLocalLogout(current);
    }
    stillActive = false;
  }
  return remoteSucceeded;
}

export type EngineRegisterOutcome =
  | { readonly challenge: string }
  | { readonly status: "duplicate-signing-key" }
  | { readonly status: "identity-already-bound"; readonly userId: string }
  | null;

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
  const rootKeys = buildRootKeysFromIdentity(tearleads.identity);
  if (!rootKeys) {
    return null;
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

  const outcome = readNonEmptyString(readRecordField(data, "outcome"));
  if (outcome === "legal_terms_outdated") {
    throw new LegalTermsOutdatedError(
      readNonEmptyString(readRecordField(data, "acceptedVersion")) ??
        input.acceptedLegalTermsVersion,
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
  await recordEngineIdentityAccountBinding(
    client,
    apiBaseUrl,
    tearleads,
    userId,
  ).catch(() => undefined);
  return { challenge: loginChallenge };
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
