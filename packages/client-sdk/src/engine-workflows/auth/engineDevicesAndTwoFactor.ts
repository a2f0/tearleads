import type {
  EngineRemoteAuthWorkflowInput,
  EngineRemoteDeviceActorInput,
} from "@tearleads/core/engine-wasm";
import type { UserDeviceDescriptor } from "@tearleads/crypto";
import { errorMessage as unknownErrorMessage } from "../../data/shared/errorMessage";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import {
  EngineRemoteWorkflowError,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteAuthWorkflow,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import { WorkflowTimeoutError } from "../engineWorkflowTimeout";
import {
  ensureAuthenticatedEngineSyncSession,
  mapDeviceDescriptorInput,
} from "./engineAuthSessionHelpers";
import {
  offerDeviceActor,
  parseEngineDeviceDescriptor,
  resolveRootPublicKeys,
} from "./engineDeviceIdentityHelpers";
import {
  type GroupKeyRefusal,
  readGroupKeyRefusals,
} from "./engineGroupKeyRefusals";
import { reportDeviceRemoval } from "./engineKeyRotationRemovals";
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
  | {
      readonly reason: string;
      readonly serverMayHaveCommitted?: boolean;
      readonly status: "unavailable";
    }
> {
  const userId = tearleads.session.userId;
  const identitySnapshot = tearleads.identity.snapshot;
  const rootPub = resolveRootPublicKeys(tearleads.identity);
  if (!userId || !rootPub) {
    return {
      reason: "Managing devices requires a signed-in identity.",
      status: "unavailable",
    };
  }
  try {
    const actor = await offerDeviceActor(identitySnapshot);
    const data = await runWithOptionalEngineRootIdentity(
      client,
      identitySnapshot,
      actor.kind === "root",
      () => tearleads.identity.snapshot === identitySnapshot,
      (hooks) =>
        runEngineRemoteAuthWorkflow(
          client,
          buildInput({
            actor,
            rootRecoveryPublicKeyBase64: rootPub.rootRecoveryPublicKeyBase64,
            rootSigningPublicKeyBase64: rootPub.rootSigningPublicKeyBase64,
            userId,
          }),
          hooks,
        ),
    );
    return onSuccess(data);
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

interface KeyRotationOptions {
  readonly organizationId?: string | null | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly userId?: string | null | undefined;
}

/** Returns what the engine answered, which is nothing if there is no user. */
async function runSharedKeyLook(
  client: EngineClient,
  tearleads: Tearleads,
  options: KeyRotationOptions & { readonly organizationId: string },
): Promise<Readonly<Record<string, unknown>>> {
  const userId = options.userId ?? tearleads.session.userId;
  const identitySnapshot = tearleads.identity.snapshot;
  const rootPub = resolveRootPublicKeys(tearleads.identity);
  if (!userId || !rootPub) {
    return {};
  }
  const actor = await offerDeviceActor(identitySnapshot);
  return runWithOptionalEngineRootIdentity(
    client,
    identitySnapshot,
    actor.kind === "root",
    () =>
      tearleads.identity.snapshot === identitySnapshot &&
      !options.signal?.aborted,
    (hooks) =>
      runEngineRemoteOrgWorkflow(
        client,
        {
          actor,
          includeAllMembers: true,
          operation: "flushPersonalOrgRotation",
          organizationId: options.organizationId,
          rootRecoveryPublicKeyBase64: rootPub.rootRecoveryPublicKeyBase64,
          rootSigningPublicKeyBase64: rootPub.rootSigningPublicKeyBase64,
          userId,
        },
        {
          ...hooks,
          signal: options.signal,
        },
      ),
  );
}

/**
 * Runs a part of the look at the keys of a shared organization's members, which
 * rotates a group that is wrapped for an old one. Nothing is left to do now
 * unless the status is `continue`.
 */
export async function lookAtSharedOrganizationKeys(
  client: EngineClient,
  tearleads: Tearleads,
  options: KeyRotationOptions & { readonly organizationId: string },
): Promise<{
  readonly refusals: ReadonlyArray<GroupKeyRefusal>;
  readonly status: string | null;
}> {
  const data = await runSharedKeyLook(client, tearleads, options);
  return {
    refusals: readGroupKeyRefusals(data, options.organizationId),
    status: readNonEmptyString(readRecordField(data, "status")),
  };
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
  if (outcome.status === "removed" && !outcome.thisInstall) {
    reportDeviceRemoval(client);
    return outcome;
  }
  if (outcome.status !== "unavailable") return outcome;
  const { reason, serverMayHaveCommitted: mayBeRemoved, status } = outcome;
  // The server may have removed the device without this install hearing of it.
  if (mayBeRemoved) reportDeviceRemoval(client);
  return { mayBeRemoved, reason, status };
}
