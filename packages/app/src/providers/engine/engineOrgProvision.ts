import { PROVISIONED_SYSTEM_CONTAINER_SPECS } from "@tearleads/app-domain/stores/systemContainers";
import type {
  EngineClient,
  SessionCreateOrganizationResult,
  Tearleads,
} from "@tearleads/client-sdk";
import { ensureAuthenticatedEngineSyncSession } from "./engineAuthSessionHelpers";
import {
  readNonEmptyString,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "./engineRemoteWorkflow";

export async function createOrganizationViaEngine(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string | undefined,
  options: {
    readonly organizationProfileName?: string | undefined;
    readonly replacesOrganizationId?: string | undefined;
    readonly rosterProfileNickname?: string | undefined;
  } = {},
): Promise<SessionCreateOrganizationResult | null> {
  const identitySnapshot = tearleads.identity.snapshot;
  const userId = tearleads.session.userId;
  if (!userId) return null;
  const sameSignIn = tearleads.session.captureSignIn();
  await ensureAuthenticatedEngineSyncSession(client, apiBaseUrl, tearleads);
  const trimmedName = options.organizationProfileName?.trim();
  const trimmedNickname = options.rosterProfileNickname?.trim();
  const data = await runEngineRemoteOrgWorkflow(client, {
    operation: "provisionOrganization",
    ...(trimmedName ? { organizationProfileName: trimmedName } : {}),
    ...(options.replacesOrganizationId
      ? { replacesOrganizationId: options.replacesOrganizationId }
      : {}),
    ...(trimmedNickname ? { rosterProfileNickname: trimmedNickname } : {}),
    systemContainers: PROVISIONED_SYSTEM_CONTAINER_SPECS.map((spec) => ({
      ...(spec.icon ? { icon: spec.icon } : {}),
      name: spec.name,
      slotNamespace: spec.slotNamespace,
    })),
    userId,
  });
  if (
    !sameSignIn() ||
    tearleads.session.userId !== userId ||
    tearleads.identity.snapshot !== identitySnapshot
  ) {
    return null;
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
