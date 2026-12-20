import type {
  EngineRemoteAuthWorkflowInput,
  EngineRemoteDeviceActorInput,
} from "@tearleads/core/engine-wasm";
import type { UserDeviceDescriptor } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { errorMessage as unknownErrorMessage } from "../../data/shared/errorMessage";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { resolveCanonicalApiOrigin } from "../engineLiveSyncCredentials";
import {
  EngineRemoteWorkflowError,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteAuthWorkflow,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import { WorkflowTimeoutError } from "../engineWorkflowTimeout";
import { mapDeviceDescriptorInput } from "./engineAuthSessionHelpers";
import {
  extractApprovedRootIdentity,
  parseEngineDeviceDescriptor,
  resolveMutationActor,
  resolveRootPublicKeys,
} from "./engineDeviceIdentityHelpers";
import {
  type GroupKeyRefusal,
  readGroupKeyRefusals,
} from "./engineGroupKeyRefusals";
import { reportDeviceRemoval } from "./engineKeyRotationRemovals";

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

async function resolvePreferredDeviceActor(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl?: string | undefined,
  explicitUserId?: string | null | undefined,
): Promise<EngineRemoteDeviceActorInput> {
  const userId = explicitUserId ?? tearleads.session.userId;
  const trustDomain = apiBaseUrl ? resolveCanonicalApiOrigin(apiBaseUrl) : null;
  if (userId && trustDomain) {
    const enrolled = await client
      .dispatch({
        identityTrustDomain: trustDomain,
        method: "getDeviceEnrollment",
        userId,
      })
      .catch(() => null);
    if (
      enrolled?.kind === "deviceEnrollment" &&
      enrolled.enrollment?.status === "enrolled"
    ) {
      return { kind: "enrolledDevice" };
    }
  }
  return resolveMutationActor(tearleads.identity) ?? { kind: "enrolledDevice" };
}

async function runDeviceMutation<TSuccess>(
  client: EngineClient,
  tearleads: Tearleads,
  buildInput: (
    creds: DeviceMutationCredentials,
  ) => EngineRemoteAuthWorkflowInput,
  onSuccess: (data: Readonly<Record<string, unknown>>) => TSuccess,
  apiBaseUrl?: string | undefined,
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
  const rootPub = resolveRootPublicKeys(tearleads.identity);
  if (!userId || !rootPub) {
    return {
      reason: "Managing devices requires a signed-in identity.",
      status: "unavailable",
    };
  }
  const actor = await resolvePreferredDeviceActor(
    client,
    tearleads,
    apiBaseUrl,
  );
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
  apiBaseUrl?: string | undefined,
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
    apiBaseUrl,
  );
}

export function updateEngineDeviceDescriptor(
  client: EngineClient,
  tearleads: Tearleads,
  deviceId: string,
  descriptor: UserDeviceDescriptor | null,
  apiBaseUrl?: string | undefined,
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
    apiBaseUrl,
  );
}

interface KeyRotationOptions {
  readonly apiBaseUrl?: string | undefined;
  readonly includeAllMembers?: boolean | undefined;
  readonly organizationId?: string | null | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly userId?: string | null | undefined;
}

/** Returns what the engine answered, which is nothing if there is no user. */
async function runKeyRotation(
  client: EngineClient,
  tearleads: Tearleads,
  includeAllMembers: boolean,
  options?: KeyRotationOptions,
): Promise<Readonly<Record<string, unknown>>> {
  const userId = options?.userId ?? tearleads.session.userId;
  const organizationId =
    options?.organizationId ?? tearleads.session.snapshot.defaultOrganizationId;
  const rootPub = resolveRootPublicKeys(tearleads.identity);
  if (!userId || !organizationId || !rootPub) {
    return {};
  }
  const actor = await resolvePreferredDeviceActor(
    client,
    tearleads,
    options?.apiBaseUrl,
    userId,
  );
  return runEngineRemoteOrgWorkflow(
    client,
    {
      actor,
      ...(includeAllMembers ? { includeAllMembers } : {}),
      operation: "flushPersonalOrgRotation",
      organizationId,
      rootRecoveryPublicKeyBase64: rootPub.rootRecoveryPublicKeyBase64,
      rootSigningPublicKeyBase64: rootPub.rootSigningPublicKeyBase64,
      userId,
    },
    { signal: options?.signal },
  );
}

/**
 * Rotates the groups still wrapped to an older user key. Returns `unanswered`
 * while a removal asked for here may still reach the server, `none` if there was
 * nothing to rotate, or null if nobody is signed in.
 */
export async function runEnginePersonalOrgRotation(
  client: EngineClient,
  tearleads: Tearleads,
  options?: KeyRotationOptions,
): Promise<string | null> {
  const data = await runKeyRotation(
    client,
    tearleads,
    options?.includeAllMembers === true,
    options,
  );
  return readNonEmptyString(readRecordField(data, "status"));
}

/** Rotates the groups of the user's personal organization if one needs it. */
export async function flushEnginePersonalOrgRotation(
  client: EngineClient,
  tearleads: Tearleads,
  options?: KeyRotationOptions,
): Promise<boolean> {
  const status = await runEnginePersonalOrgRotation(client, tearleads, options);
  return status === "rotated";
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
  const data = await runKeyRotation(client, tearleads, true, options);
  return {
    refusals: readGroupKeyRefusals(data, options.organizationId),
    status: readNonEmptyString(readRecordField(data, "status")),
  };
}

export async function removeEngineDevice(
  client: EngineClient,
  tearleads: Tearleads,
  deviceId: string,
  apiBaseUrl?: string | undefined,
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
    apiBaseUrl,
  );
  if (
    outcome.status === "removed" &&
    !outcome.thisInstall &&
    tearleads.session.snapshot.defaultOrganizationId
  ) {
    const personalOrgRotated = await flushEnginePersonalOrgRotation(
      client,
      tearleads,
      { apiBaseUrl },
    ).catch(() => false);
    reportDeviceRemoval(client, { personalOrgRotated });
    return { ...outcome, personalOrgRotated };
  }
  if (outcome.status !== "unavailable") return outcome;
  const { reason, serverMayHaveCommitted: mayBeRemoved, status } = outcome;
  // The server may have removed the device without this install hearing of it.
  if (mayBeRemoved) reportDeviceRemoval(client, { personalOrgRotated: false });
  return { mayBeRemoved, reason, status };
}
