import { ORGANIZATION_TRASH_SLOT_NAMESPACE } from "@tearleads/validators/containerSystemSlot";
import type { ProvisionedSystemContainerSpec } from "../../workflows/registration";

const DEFAULT_PROVISIONED_SYSTEM_CONTAINERS: ReadonlyArray<ProvisionedSystemContainerSpec> =
  [
    {
      icon: "theme:trash",
      name: "Trash",
      slotNamespace: ORGANIZATION_TRASH_SLOT_NAMESPACE,
    },
  ];

import type { SessionCreateOrganizationResult } from "../../client";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { ensureAuthenticatedEngineSyncSession } from "../auth/engineAuthSessionHelpers";
import {
  readNonEmptyString,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";

export async function createOrganizationViaEngine(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string | undefined,
  options: {
    readonly organizationProfileName?: string | undefined;
    readonly replacesOrganizationId?: string | undefined;
    readonly rosterProfileNickname?: string | undefined;
    readonly systemContainers?:
      | ReadonlyArray<ProvisionedSystemContainerSpec>
      | undefined;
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
    systemContainers: (
      options.systemContainers ?? DEFAULT_PROVISIONED_SYSTEM_CONTAINERS
    ).map((spec) => ({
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
