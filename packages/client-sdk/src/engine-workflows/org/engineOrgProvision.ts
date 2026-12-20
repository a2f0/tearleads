import type { SessionCreateOrganizationResult } from "../../client";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { ensureAuthenticatedEngineSyncSession } from "../auth/engineAuthSessionHelpers";
import {
  EngineRemoteWorkflowError,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import {
  DEFAULT_PROVISIONED_SYSTEM_CONTAINERS,
  type ProvisionedSystemContainerSpec,
} from "./defaultProvisionedSystemContainers";

interface CreateOrganizationViaEngineOptions {
  readonly organizationProfileName?: string | undefined;
  readonly replacesOrganizationId?: string | undefined;
  readonly rosterProfileNickname?: string | undefined;
  readonly systemContainers?:
    | ReadonlyArray<ProvisionedSystemContainerSpec>
    | undefined;
}

export function createOrganizationViaEngine(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string | undefined,
  options: CreateOrganizationViaEngineOptions = {},
): Promise<SessionCreateOrganizationResult | null> {
  return provisionOrganization(client, tearleads, apiBaseUrl, options, false);
}

/**
 * Creates the organization that a restored store subscription moves to. The
 * engine keeps the attempt until `completeStoreRestoreOrganization`, so a second
 * try after a crash or a lost answer returns the same organization.
 */
export function prepareStoreRestoreOrganization(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string | undefined,
  organizationProfileName: string,
): Promise<SessionCreateOrganizationResult | null> {
  const options = { organizationProfileName };
  return provisionOrganization(client, tearleads, apiBaseUrl, options, true);
}

function isSameAuthenticatedSession(
  tearleads: Tearleads,
  sameSignIn: () => boolean,
  userId: string,
  identitySnapshot: Tearleads["identity"]["snapshot"],
): boolean {
  return (
    sameSignIn() &&
    tearleads.session.userId === userId &&
    tearleads.identity.snapshot === identitySnapshot
  );
}

/**
 * Forgets the attempt, so that a later restore starts a new one. Call it only
 * after the server confirmed the claim. Earlier, a failed claim would leave the
 * next try without its organization, and it would create a second one.
 */
export async function completeStoreRestoreOrganization(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string | undefined,
  organizationId: string,
): Promise<boolean> {
  const identitySnapshot = tearleads.identity.snapshot;
  const userId = tearleads.session.userId;
  if (!userId) return false;
  const sameSignIn = tearleads.session.captureSignIn();
  await ensureAuthenticatedEngineSyncSession(client, apiBaseUrl, tearleads);
  if (
    !isSameAuthenticatedSession(tearleads, sameSignIn, userId, identitySnapshot)
  ) {
    return false;
  }
  const data = await runEngineRemoteOrgWorkflow(client, {
    finalizeReplacement: true,
    nativeSubscriptionRestore: true,
    operation: "createOrganization",
    organizationId,
    userId,
  });
  if (
    !isSameAuthenticatedSession(tearleads, sameSignIn, userId, identitySnapshot)
  ) {
    return false;
  }
  return (
    readRecordField(data, "removed") === true &&
    readRecordField(data, "organizationId") === organizationId
  );
}

async function provisionOrganization(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string | undefined,
  options: CreateOrganizationViaEngineOptions,
  nativeSubscriptionRestore: boolean,
): Promise<SessionCreateOrganizationResult | null> {
  const identitySnapshot = tearleads.identity.snapshot;
  const userId = tearleads.session.userId;
  if (!userId) return null;
  const sameSignIn = tearleads.session.captureSignIn();
  await ensureAuthenticatedEngineSyncSession(client, apiBaseUrl, tearleads);
  if (
    !isSameAuthenticatedSession(tearleads, sameSignIn, userId, identitySnapshot)
  ) {
    return null;
  }
  const trimmedName = options.organizationProfileName?.trim();
  const trimmedNickname = options.rosterProfileNickname?.trim();
  const sharedFields = {
    operation: "provisionOrganization" as const,
    ...(trimmedName ? { organizationProfileName: trimmedName } : {}),
    ...(trimmedNickname ? { rosterProfileNickname: trimmedNickname } : {}),
    systemContainers: (
      options.systemContainers ?? DEFAULT_PROVISIONED_SYSTEM_CONTAINERS
    ).map((spec) => ({
      ...(spec.icon ? { icon: spec.icon } : {}),
      name: spec.name,
      slotNamespace: spec.slotNamespace,
    })),
    userId,
  };
  const data = await runEngineRemoteOrgWorkflow(
    client,
    nativeSubscriptionRestore
      ? { ...sharedFields, nativeSubscriptionRestore: true as const }
      : {
          ...sharedFields,
          ...(options.replacesOrganizationId
            ? { replacesOrganizationId: options.replacesOrganizationId }
            : {}),
        },
  );
  if (
    !isSameAuthenticatedSession(tearleads, sameSignIn, userId, identitySnapshot)
  ) {
    return null;
  }
  // Results and not failed workflows, so that the engine keeps what it has just
  // verified: that the device was removed, or that its key is old.
  const errorCode = readNonEmptyString(readRecordField(data, "code"));
  if (errorCode === "device_removed" || errorCode === "user_key_behind") {
    throw new EngineRemoteWorkflowError(
      readNonEmptyString(readRecordField(data, "error")) ?? errorCode,
      { errorCode, operation: "provisionOrganization" },
    );
  }
  const organizationId = readNonEmptyString(
    readRecordField(data, "organizationId"),
  );
  const containerId = readNonEmptyString(
    readRecordField(data, "rootContainerId"),
  );
  if (!organizationId || !containerId) {
    return null;
  }
  return { containerId, organizationId };
}
