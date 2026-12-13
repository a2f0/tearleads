import {
  type EngineClient,
  type Tearleads,
  type TwoFactorAnswer,
  TwoFactorRequestError,
  type TwoFactorSetup,
  type TwoFactorStatus,
  type UserDeviceDescriptor,
} from "@tearleads/client-sdk";
import type {
  EngineRemoteAuthWorkflowInput,
  EngineRemoteDeviceActorInput,
} from "@tearleads/core/engine-wasm";
import { bytesToBase64 } from "@tearleads/encoding";
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";
import {
  buildRootKeysFromIdentity,
  mapDeviceDescriptorInput,
} from "./engineAuthSessionHelpers";
import {
  EngineRemoteWorkflowError,
  generateEngineClaimToken,
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteAuthWorkflow,
} from "./engineRemoteWorkflow";

type UserDeviceList = Awaited<ReturnType<Tearleads["devices"]["list"]>>;
type RenameDeviceOutcome = Awaited<ReturnType<Tearleads["devices"]["rename"]>>;
type UpdateDeviceDescriptorOutcome = Awaited<
  ReturnType<Tearleads["devices"]["updateDescriptor"]>
>;
type RemoveDeviceOutcome = Awaited<ReturnType<Tearleads["devices"]["remove"]>>;

export function parseEngineDeviceDescriptor(
  value: unknown,
): UserDeviceDescriptor | null {
  if (!isPlainRecord(value)) return null;
  const platform = readRecordField(value, "platform");
  if (
    platform !== "android" &&
    platform !== "cli" &&
    platform !== "desktop" &&
    platform !== "ios" &&
    platform !== "web"
  ) {
    return null;
  }
  return { os: readNonEmptyString(readRecordField(value, "os")), platform };
}

export function resolveRootPublicKeys(identity: Tearleads["identity"]): {
  readonly rootRecoveryPublicKeyBase64: string;
  readonly rootSigningPublicKeyBase64: string;
} | null {
  const { encapsulationKeyPair, rootIdentity, signingKeyPair } = identity;
  if (signingKeyPair && encapsulationKeyPair) {
    return {
      rootRecoveryPublicKeyBase64: bytesToBase64(
        encapsulationKeyPair.publicKey,
      ),
      rootSigningPublicKeyBase64: bytesToBase64(
        signingKeyPair.signingPublicKey,
      ),
    };
  }
  if (rootIdentity) {
    return {
      rootRecoveryPublicKeyBase64: bytesToBase64(
        rootIdentity.encapsulationPublicKey,
      ),
      rootSigningPublicKeyBase64: bytesToBase64(rootIdentity.signingPublicKey),
    };
  }
  return null;
}

export function resolveMutationActor(
  identity: Tearleads["identity"],
): EngineRemoteDeviceActorInput | null {
  const rootKeys = buildRootKeysFromIdentity(identity);
  return rootKeys ? { kind: "root", ...rootKeys } : null;
}

export async function listEngineDevices(
  client: EngineClient,
  tearleads: Tearleads,
): Promise<UserDeviceList> {
  const userId = tearleads.session.userId;
  const rootPub = resolveRootPublicKeys(tearleads.identity);
  // Root-backed installs unwrap with `encapsulationKeyPair.secretKey`;
  // paired/recovered device-key-only installs unwrap with their current user
  // encryption epoch secret key (`userEncryptionSecretKeys` is ordered
  // newest-first by `deriveUserEncryptionSecretKeys`).
  const unwrapSecret =
    tearleads.identity.encapsulationKeyPair?.secretKey ??
    tearleads.runtime.input().crypto.userEncryptionSecretKeys?.[0] ??
    null;
  if (!userId || !rootPub || !unwrapSecret) {
    throw new Error("Managing devices needs a signed-in session.");
  }
  const data = await runEngineRemoteAuthWorkflow(client, {
    operation: "listDevices",
    rootRecoveryPublicKeyBase64: rootPub.rootRecoveryPublicKeyBase64,
    rootSigningPublicKeyBase64: rootPub.rootSigningPublicKeyBase64,
    unwrapSecretKeyBase64: bytesToBase64(unwrapSecret),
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
  // Rust `parse_device_actor` for rename/descriptor/remove currently accepts
  // only `"root"` or explicit `"device"` secret keys (unlike
  // `approveDevicePairing` which accepts `{ kind: "enrolledDevice" }`). Fail
  // closed on device-key-only installs until Rust supports `"enrolledDevice"`
  // for device mutations too.
  const actor = resolveMutationActor(tearleads.identity);
  if (!userId || !rootPub || !actor) {
    return {
      reason:
        "Device management mutations require root keys until enrolled-device actor support lands in the Rust engine.",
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

export function removeEngineDevice(
  client: EngineClient,
  tearleads: Tearleads,
  deviceId: string,
): Promise<RemoveDeviceOutcome> {
  return runDeviceMutation(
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
    return parseTwoFactorStatus(data);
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
    const recoveryCodes = readRecordField(data, "recoveryCodes");
    return Array.isArray(recoveryCodes)
      ? recoveryCodes.filter((c): c is string => typeof c === "string")
      : [];
  } catch (error: unknown) {
    mapTwoFactorWorkflowError(error);
  }
}
