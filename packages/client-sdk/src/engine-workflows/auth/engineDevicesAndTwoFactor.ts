import type {
  EngineRemoteAuthWorkflowInput,
  EngineRemoteDeviceActorInput,
} from "@tearleads/core/engine-wasm";
import type { UserDeviceDescriptor } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  type TwoFactorAnswer,
  TwoFactorRequestError,
  type TwoFactorSetup,
  type TwoFactorStatus,
} from "../../client";
import { errorMessage as unknownErrorMessage } from "../../data/shared/errorMessage";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import {
  EngineRemoteWorkflowError,
  generateEngineClaimToken,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteAuthWorkflow,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import { mapDeviceDescriptorInput } from "./engineAuthSessionHelpers";
import {
  extractApprovedRootIdentity,
  parseEngineDeviceDescriptor,
  resolveMutationActor,
  resolveRootPublicKeys,
} from "./engineDeviceIdentityHelpers";

export {
  extractApprovedRootIdentity,
  parseEngineDeviceDescriptor,
  resolveMutationActor,
  resolveRootPublicKeys,
};

type UserDeviceList = Awaited<ReturnType<Tearleads["devices"]["list"]>>;
type RenameDeviceOutcome = Awaited<ReturnType<Tearleads["devices"]["rename"]>>;
type UpdateDeviceDescriptorOutcome = Awaited<
  ReturnType<Tearleads["devices"]["updateDescriptor"]>
>;
type RemoveDeviceOutcome = Awaited<ReturnType<Tearleads["devices"]["remove"]>>;

export async function listEngineDevices(
  client: EngineClient,
  tearleads: Tearleads,
): Promise<UserDeviceList> {
  const userId = tearleads.session.userId;
  const rootPub = resolveRootPublicKeys(tearleads.identity);
  // Root-backed installs unwrap with `encapsulationKeyPair.secretKey`;
  // paired/recovered device-key-only installs omit `unwrapSecretKeyBase64` so
  // Rust unwraps directly with the enrolled device's ML-KEM-1024 secret key.
  const unwrapSecret =
    tearleads.identity.encapsulationKeyPair?.secretKey ?? null;
  if (!userId || !rootPub) {
    throw new Error("Managing devices needs a signed-in session.");
  }
  const data = await runEngineRemoteAuthWorkflow(client, {
    operation: "listDevices",
    rootRecoveryPublicKeyBase64: rootPub.rootRecoveryPublicKeyBase64,
    rootSigningPublicKeyBase64: rootPub.rootSigningPublicKeyBase64,
    ...(unwrapSecret
      ? { unwrapSecretKeyBase64: bytesToBase64(unwrapSecret) }
      : {}),
    userId,
  });
  const devicesField = readRecordField(data, "devices");
  const raw: unknown[] = Array.isArray(devicesField) ? devicesField : [];
  return raw
    .filter((entry): entry is Readonly<Record<string, unknown>> =>
      Boolean(entry && typeof entry === "object" && !Array.isArray(entry)),
    )
    .map((row) => ({
      addedAt: readNonEmptyString(readRecordField(row, "addedAt")) ?? "",
      descriptor: parseEngineDeviceDescriptor(
        readRecordField(row, "descriptor"),
      ),
      deviceId: readNonEmptyString(readRecordField(row, "deviceId")) ?? "",
      isThisInstall: readRecordField(row, "isCurrentDevice") === true,
      label: readNonEmptyString(readRecordField(row, "label")),
    }));
}

interface DeviceMutationCredentials {
  readonly actor: EngineRemoteDeviceActorInput;
  readonly rootRecoveryPublicKeyBase64: string;
  readonly rootSigningPublicKeyBase64: string;
  readonly userId: string;
}

async function runDeviceMutation<TSuccess>(
  client: EngineClient,
  tearleads: Tearleads,
  buildInput: (
    creds: DeviceMutationCredentials,
  ) => EngineRemoteAuthWorkflowInput,
  onSuccess: (data: Readonly<Record<string, unknown>>) => TSuccess,
): Promise<
  | TSuccess
  | { readonly status: "not_active" }
  | { readonly reason: string; readonly status: "unavailable" }
> {
  const userId = tearleads.session.userId;
  const rootPub = resolveRootPublicKeys(tearleads.identity);
  const actor: EngineRemoteDeviceActorInput = resolveMutationActor(
    tearleads.identity,
  ) ?? { kind: "enrolledDevice" };
  if (!userId || !rootPub) {
    return {
      reason: "Managing devices requires a signed-in identity.",
      status: "unavailable",
    };
  }
  try {
    const data = await runEngineRemoteAuthWorkflow(
      client,
      buildInput({
        actor,
        rootRecoveryPublicKeyBase64: rootPub.rootRecoveryPublicKeyBase64,
        rootSigningPublicKeyBase64: rootPub.rootSigningPublicKeyBase64,
        userId,
      }),
    );
    return onSuccess(data);
  } catch (error: unknown) {
    if (error instanceof EngineRemoteWorkflowError && error.status === 404) {
      return { status: "not_active" };
    }
    return { reason: unknownErrorMessage(error), status: "unavailable" };
  }
}

export function renameEngineDevice(
  client: EngineClient,
  tearleads: Tearleads,
  deviceId: string,
  label: string | null,
): Promise<RenameDeviceOutcome> {
  return runDeviceMutation(
    client,
    tearleads,
    (creds) => ({
      ...creds,
      ...(label !== null ? { newLabel: label } : {}),
      operation: "renameDevice",
      targetDeviceId: deviceId,
    }),
    () => ({ label, status: "renamed" as const }),
  );
}

export function updateEngineDeviceDescriptor(
  client: EngineClient,
  tearleads: Tearleads,
  deviceId: string,
  descriptor: UserDeviceDescriptor | null,
): Promise<UpdateDeviceDescriptorOutcome> {
  return runDeviceMutation(
    client,
    tearleads,
    (creds) => ({
      ...creds,
      descriptor: mapDeviceDescriptorInput(descriptor) ?? null,
      operation: "updateDeviceDescriptor",
      targetDeviceId: deviceId,
    }),
    () => ({ descriptor, status: "updated" as const }),
  );
}

export async function flushEnginePersonalOrgRotation(
  client: EngineClient,
  tearleads: Tearleads,
  options?: { readonly organizationId?: string | null | undefined },
): Promise<boolean> {
  const userId = tearleads.session.userId;
  const organizationId =
    options?.organizationId ?? tearleads.session.snapshot.defaultOrganizationId;
  const rootPub = resolveRootPublicKeys(tearleads.identity);
  if (!userId || !organizationId || !rootPub) {
    return false;
  }
  const actor: EngineRemoteDeviceActorInput = resolveMutationActor(
    tearleads.identity,
  ) ?? { kind: "enrolledDevice" };
  const data = await runEngineRemoteOrgWorkflow(client, {
    actor,
    operation: "flushPersonalOrgRotation",
    organizationId,
    rootRecoveryPublicKeyBase64: rootPub.rootRecoveryPublicKeyBase64,
    rootSigningPublicKeyBase64: rootPub.rootSigningPublicKeyBase64,
    userId,
  });
  return readNonEmptyString(readRecordField(data, "status")) === "rotated";
}

export async function removeEngineDevice(
  client: EngineClient,
  tearleads: Tearleads,
  deviceId: string,
): Promise<RemoveDeviceOutcome> {
  const outcome = await runDeviceMutation(
    client,
    tearleads,
    (creds) => ({
      ...creds,
      operation: "removeDevice",
      targetDeviceId: deviceId,
    }),
    (data) => {
      const thisInstall =
        readRecordField(data, "removedCurrentDevice") === true;
      if (thisInstall) {
        tearleads.session.logout();
      }
      return { status: "removed" as const, thisInstall };
    },
  );
  if (outcome.status === "removed" && !outcome.thisInstall) {
    await flushEnginePersonalOrgRotation(client, tearleads).catch(
      () => undefined,
    );
  }
  return outcome;
}

function mapTwoFactorWorkflowError(error: unknown): never {
  if (error instanceof EngineRemoteWorkflowError) {
    throw new TwoFactorRequestError(
      error.message,
      error.errorCode,
      error.status ?? 0,
    );
  }
  throw error;
}

function parseTwoFactorStatus(
  data: Readonly<Record<string, unknown>>,
): TwoFactorStatus {
  const requiredOrgIds = readRecordField(data, "requiredByOrganizationIds");
  const recoveryCodesRemaining = readRecordField(
    data,
    "recoveryCodesRemaining",
  );
  return {
    enabled: readRecordField(data, "enabled") === true,
    recoveryCodesRemaining:
      typeof recoveryCodesRemaining === "number" ? recoveryCodesRemaining : 0,
    requiredByOrganizationIds: Array.isArray(requiredOrgIds)
      ? requiredOrgIds.filter((id): id is string => typeof id === "string")
      : [],
    sessionVerified: readRecordField(data, "sessionVerified") === true,
  };
}

export interface EngineTwoFactorSetupResult {
  readonly setup: TwoFactorSetup;
  readonly setupChallenge: string;
}

interface TwoFactorStatusCacheEntry {
  authToken: string;
  readonly listeners: Set<() => void>;
  pending?: Promise<TwoFactorStatus> | undefined;
  status?: TwoFactorStatus | undefined;
}
const twoFactorStatusCache = new WeakMap<
  EngineClient,
  TwoFactorStatusCacheEntry
>();

function getTwoFactorCacheEntry(
  client: EngineClient,
): TwoFactorStatusCacheEntry {
  const existing = twoFactorStatusCache.get(client);
  if (existing) return existing;
  const created: TwoFactorStatusCacheEntry = {
    authToken: "",
    listeners: new Set(),
  };
  twoFactorStatusCache.set(client, created);
  return created;
}

function notifyTwoFactorCache(
  client: EngineClient,
  nextStatus?: TwoFactorStatus,
): void {
  const entry = twoFactorStatusCache.get(client);
  if (!entry) return;
  entry.pending = undefined;
  entry.status = nextStatus;
  for (const listener of Array.from(entry.listeners)) listener();
}

export function readCachedEngineTwoFactorStatus(
  client: EngineClient,
  authToken: string,
): TwoFactorStatus | null {
  const entry = twoFactorStatusCache.get(client);
  return entry && entry.authToken === authToken ? (entry.status ?? null) : null;
}

export function subscribeEngineTwoFactorStatus(
  client: EngineClient,
  listener: () => void,
): () => void {
  const entry = getTwoFactorCacheEntry(client);
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
  };
}

export function getCachedEngineTwoFactorStatus(
  client: EngineClient,
  authToken: string,
): Promise<TwoFactorStatus> {
  const entry = getTwoFactorCacheEntry(client);
  if (entry.authToken !== authToken) {
    entry.authToken = authToken;
    entry.status = undefined;
    entry.pending = undefined;
  }
  if (entry.status) return Promise.resolve(entry.status);
  if (entry.pending) return entry.pending;
  const req = getEngineTwoFactorStatus(client).then(
    (status) => {
      if (entry.authToken === authToken) {
        entry.status = status;
        entry.pending = undefined;
        for (const listener of Array.from(entry.listeners)) listener();
      }
      return status;
    },
    (error: unknown) => {
      if (entry.pending === req) entry.pending = undefined;
      throw error;
    },
  );
  entry.pending = req;
  return req;
}

export async function getEngineTwoFactorStatus(
  client: EngineClient,
): Promise<TwoFactorStatus> {
  try {
    const data = await runEngineRemoteAuthWorkflow(client, {
      operation: "twoFactorStatus",
    });
    return parseTwoFactorStatus(data);
  } catch (error: unknown) {
    mapTwoFactorWorkflowError(error);
  }
}

export async function beginEngineTwoFactorSetup(
  client: EngineClient,
  tearleads: Tearleads,
): Promise<EngineTwoFactorSetupResult> {
  const signingKeyPair = tearleads.identity.signingKeyPair;
  if (!signingKeyPair) {
    throw new TwoFactorRequestError(
      "Two-factor setup requires the account root signing key.",
      "root_key_required",
      403,
    );
  }
  const claimToken = generateEngineClaimToken();
  try {
    const data = await runEngineRemoteAuthWorkflow(client, {
      claimToken,
      operation: "twoFactorSetup",
      rootSigningPublicKeyBase64: bytesToBase64(
        signingKeyPair.signingPublicKey,
      ),
      rootSigningSecretKeyBase64: bytesToBase64(
        signingKeyPair.signingPrivateKey,
      ),
    });
    return {
      setup: {
        otpauthUri:
          readNonEmptyString(readRecordField(data, "otpauthUri")) ?? "",
        secret: readNonEmptyString(readRecordField(data, "secret")) ?? "",
      },
      setupChallenge:
        readNonEmptyString(readRecordField(data, "setupChallenge")) ?? "",
    };
  } catch (error: unknown) {
    mapTwoFactorWorkflowError(error);
  }
}

export async function enableEngineTwoFactor(
  client: EngineClient,
  tearleads: Tearleads,
  input: {
    readonly code: string;
    readonly rememberDevice: boolean;
    readonly setupChallenge: string;
  },
): Promise<string[]> {
  const signingKeyPair = tearleads.identity.signingKeyPair;
  if (!signingKeyPair) {
    throw new TwoFactorRequestError(
      "Two-factor setup requires the account root signing key.",
      "root_key_required",
      403,
    );
  }
  const claimToken = generateEngineClaimToken();
  try {
    const data = await runEngineRemoteAuthWorkflow(client, {
      claimToken,
      operation: "twoFactorEnable",
      rememberDevice: input.rememberDevice,
      rootSigningPublicKeyBase64: bytesToBase64(
        signingKeyPair.signingPublicKey,
      ),
      rootSigningSecretKeyBase64: bytesToBase64(
        signingKeyPair.signingPrivateKey,
      ),
      setupChallenge: input.setupChallenge,
      totpCode: input.code,
    });
    const deviceToken = readNonEmptyString(
      readRecordField(data, "deviceToken"),
    );
    if (deviceToken) {
      tearleads.session.setContext({ twoFactorDeviceToken: deviceToken });
    }
    notifyTwoFactorCache(client);
    const recoveryCodes = readRecordField(data, "recoveryCodes");
    return Array.isArray(recoveryCodes)
      ? recoveryCodes.filter((c): c is string => typeof c === "string")
      : [];
  } catch (error: unknown) {
    mapTwoFactorWorkflowError(error);
  }
}

export async function disableEngineTwoFactor(
  client: EngineClient,
  answer: TwoFactorAnswer,
): Promise<TwoFactorStatus> {
  try {
    const data = await runEngineRemoteAuthWorkflow(client, {
      code: answer.code,
      method: answer.method,
      operation: "twoFactorDisable",
    });
    const status = parseTwoFactorStatus(data);
    notifyTwoFactorCache(client, status);
    return status;
  } catch (error: unknown) {
    mapTwoFactorWorkflowError(error);
  }
}

export async function regenerateEngineTwoFactorRecoveryCodes(
  client: EngineClient,
  answer: TwoFactorAnswer,
): Promise<string[]> {
  const claimToken = generateEngineClaimToken();
  try {
    const data = await runEngineRemoteAuthWorkflow(client, {
      claimToken,
      code: answer.code,
      method: answer.method,
      operation: "twoFactorRegenerateRecoveryCodes",
    });
    notifyTwoFactorCache(client);
    const recoveryCodes = readRecordField(data, "recoveryCodes");
    return Array.isArray(recoveryCodes)
      ? recoveryCodes.filter((c): c is string => typeof c === "string")
      : [];
  } catch (error: unknown) {
    mapTwoFactorWorkflowError(error);
  }
}
