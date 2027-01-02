import type { UserDeviceDescriptor } from "@tearleads/crypto";
import { errorMessage as unknownErrorMessage } from "../../data/shared/errorMessage";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import {
  EngineRemoteWorkflowError,
  readRecordField,
  readTextField,
  runEngineRemoteAuthWorkflow,
} from "../engineRemoteWorkflow";
import { WorkflowTimeoutError } from "../engineWorkflowTimeout";
import {
  ensureAuthenticatedEngineSyncSession,
  mapDeviceDescriptorInput,
} from "./engineAuthSessionHelpers";
import {
  bindDeviceChange,
  parseEngineDeviceDescriptor,
  resolveRootPublicKeys,
} from "./engineDeviceIdentityHelpers";
import {
  resolveRootSigningFingerprint,
  runWithOptionalEngineRootIdentity,
} from "./engineOpenIdentity";

export type { EngineTwoFactorSetupResult } from "./engineTwoFactorWorkflow";
export {
  beginEngineTwoFactorSetup,
  disableEngineTwoFactor,
  enableEngineTwoFactor,
  getCachedEngineTwoFactorStatus,
  getEngineTwoFactorStatus,
  readCachedEngineTwoFactorStatus,
  regenerateEngineTwoFactorRecoveryCodes,
  subscribeEngineTwoFactorStatus,
} from "./engineTwoFactorWorkflow";

type UserDeviceList = Awaited<ReturnType<Tearleads["devices"]["list"]>>;
type RenameDeviceOutcome = Awaited<ReturnType<Tearleads["devices"]["rename"]>>;
type UpdateDeviceDescriptorOutcome = Awaited<
  ReturnType<Tearleads["devices"]["updateDescriptor"]>
>;
type RemoveDeviceOutcome = Awaited<ReturnType<Tearleads["devices"]["remove"]>>;

/**
 * With `apiBaseUrl`, signs the engine in first, for a caller that may ask before
 * sync has started: the engine refuses the read until then.
 */
export async function listEngineDevices(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl?: string,
): Promise<UserDeviceList> {
  await ensureAuthenticatedEngineSyncSession(client, apiBaseUrl, tearleads);
  const userId = tearleads.session.userId;
  const identitySnapshot = tearleads.identity.snapshot;
  const rootPub = resolveRootPublicKeys(tearleads.identity);
  // Root-backed installs open their root identity once and unwrap with its
  // recovery secret key inside the engine; device-backed installs omit
  // `useOpenRootIdentity` so Rust unwraps with the enrolled device's key.
  const rootSigningKeyFingerprint =
    await resolveRootSigningFingerprint(identitySnapshot);
  if (!userId || !rootPub) {
    throw new Error("Managing devices needs a signed-in session.");
  }
  const data = await runWithOptionalEngineRootIdentity(
    client,
    identitySnapshot,
    rootSigningKeyFingerprint !== null,
    () => tearleads.identity.snapshot === identitySnapshot,
    (hooks) =>
      runEngineRemoteAuthWorkflow(
        client,
        {
          operation: "listDevices",
          rootRecoveryPublicKeyBase64: rootPub.rootRecoveryPublicKeyBase64,
          rootSigningPublicKeyBase64: rootPub.rootSigningPublicKeyBase64,
          ...(rootSigningKeyFingerprint
            ? {
                rootSigningKeyFingerprint,
                useOpenRootIdentity: true,
              }
            : {}),
          userId,
        },
        hooks,
      ),
  );
  const devicesField = readRecordField(data, "devices");
  const raw: unknown[] = Array.isArray(devicesField) ? devicesField : [];
  return raw
    .filter((entry): entry is Readonly<Record<string, unknown>> =>
      Boolean(entry && typeof entry === "object" && !Array.isArray(entry)),
    )
    .map((row) => ({
      addedAt: readTextField(row, "addedAt") ?? "",
      descriptor: parseEngineDeviceDescriptor(
        readRecordField(row, "descriptor"),
      ),
      deviceId: readTextField(row, "deviceId") ?? "",
      isThisInstall: readRecordField(row, "isCurrentDevice") === true,
      label: readTextField(row, "label"),
    }));
}

type DeviceChange = NonNullable<ReturnType<typeof bindDeviceChange>>;

async function runDeviceMutation<TSuccess>(
  client: EngineClient,
  tearleads: Tearleads,
  buildInput: Parameters<DeviceChange>[0],
  onSuccess: (data: Readonly<Record<string, unknown>>) => TSuccess,
): Promise<
  | TSuccess
  | { readonly status: "not_active" }
  | {
      readonly reason: string;
      readonly serverMayHaveCommitted?: boolean;
      readonly status: "unavailable";
    }
> {
  const runChange = bindDeviceChange(client, tearleads);
  if (!runChange) {
    return {
      reason: "Managing devices requires a signed-in identity.",
      status: "unavailable",
    };
  }
  try {
    return onSuccess(await runChange(buildInput));
  } catch (error: unknown) {
    const refusal = error instanceof EngineRemoteWorkflowError ? error : null;
    if (refusal?.status === 404) return { status: "not_active" };
    return {
      reason: unknownErrorMessage(error),
      serverMayHaveCommitted:
        error instanceof WorkflowTimeoutError ||
        refusal?.serverMayHaveCommitted === true,
      status: "unavailable",
    };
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

export async function removeEngineDevice(
  client: EngineClient,
  tearleads: Tearleads,
  deviceId: string,
): Promise<RemoveDeviceOutcome> {
  const defaultOrganizationId =
    tearleads.session.snapshot.defaultOrganizationId;
  const outcome = await runDeviceMutation(
    client,
    tearleads,
    (creds) => ({
      ...creds,
      ...(defaultOrganizationId
        ? { organizationId: defaultOrganizationId }
        : {}),
      operation: "removeDevice",
      targetDeviceId: deviceId,
    }),
    (data) => {
      const thisInstall =
        readRecordField(data, "removedCurrentDevice") === true;
      if (thisInstall) {
        tearleads.session.logout();
      }
      const personalOrgRotated =
        !thisInstall &&
        Boolean(defaultOrganizationId) &&
        readRecordField(data, "personalOrgRotated") === true;
      return {
        ...(defaultOrganizationId && !thisInstall
          ? { personalOrgRotated }
          : {}),
        status: "removed" as const,
        thisInstall,
      };
    },
  );
  if (outcome.status !== "unavailable") return outcome;
  const { reason, serverMayHaveCommitted: mayBeRemoved, status } = outcome;
  return { mayBeRemoved, reason, status };
}
