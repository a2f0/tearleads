import type { DomainScope } from "../../data/shared/domainScope";
import { loadLocalOrganizationPolicyReference } from "../../workflows/organizations";
import { createSelectedCurrentGroupMetadataContainerVerifier } from "../../workflows/organizations/groupMetadata/currentGroupMetadataAuthority";
import { createRuntimeGroupMetadataAccess } from "../../workflows/organizations/groupMetadata/groupMetadataRuntime";
import { hydrateOrganizationGroupNames } from "../../workflows/organizations/groupNames/organizationGroupNames";
import type { OrganizationDirectoryAndGroups } from "../../workflows/organizations/readModel";
import { unwrapSecretKeysFromRuntimeCrypto } from "../../workflows/shared/runtimeInput";

import type { InternalRuntime } from "../runtime/workflowRuntime";
import {
  type ActiveOrganizationDataRuntime,
  isOrganizationDataRuntimeCurrent,
} from "./organizationWorkflowRuntime";

export async function hydrateOrganizationGroupNamesForRuntime(
  runtimeService: InternalRuntime,
  active: ActiveOrganizationDataRuntime,
  domainScope: DomainScope,
  directoryAndGroups: OrganizationDirectoryAndGroups | null | undefined,
) {
  const currentRuntime = runtimeService.workflowInput();
  if (
    directoryAndGroups &&
    isOrganizationDataRuntimeCurrent(runtimeService, active, domainScope) &&
    unwrapSecretKeysFromRuntimeCrypto(currentRuntime.crypto)
  ) {
    const stillCurrent = () =>
      isOrganizationDataRuntimeCurrent(runtimeService, active, domainScope);
    // Labels and their metadata root belong to this one reconciliation view.
    const currentRecovery = {
      resolveCurrentPolicy:
        currentRuntime.principalPolicies.createCurrentPolicyResolver(),
      recoveryBatch: {},
    };
    return hydrateOrganizationGroupNames({
      apiClient: currentRuntime.apiClient,
      directory: directoryAndGroups,
      execSql: currentRuntime.infra.execSql,
      organizationId: active.organizationId,
      organizationPolicyReference: await loadLocalOrganizationPolicyReference({
        currentUserId: active.userId,
        execSql: currentRuntime.infra.execSql,
        organizationId: active.organizationId,
        principalId: active.organizationId,
        principalType: "organization",
      }),
      reportSecurityIncident: currentRuntime.util.reportSecurityIncident,
      createCurrentNameReader: (authority) =>
        createRuntimeGroupMetadataAccess(
          currentRuntime,
          active.organizationId,
          stillCurrent,
          createSelectedCurrentGroupMetadataContainerVerifier({
            authority,
            organizationId: active.organizationId,
            stillCurrent,
          }),
        ).readName,
      readEncryptedName: createRuntimeGroupMetadataAccess(
        currentRuntime,
        active.organizationId,
        stillCurrent,
        undefined,
        currentRecovery,
      ).readName,
      resolveTrustedUserIdentity: currentRuntime.resolveTrustedUserIdentity,
      ...currentRecovery,
      stillCurrent,
    });
  }
  return directoryAndGroups;
}
