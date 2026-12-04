import {
  loadLocalOrganizationDirectoryAndGroups,
  type OrganizationMembership,
} from "../../workflows/organizations";
import type { InternalRuntime } from "../runtime/workflowRuntime";
import type { OrganizationReadModelCoordinator } from "./organizationReadModelCoordinator";
import { scheduleSharedOrganizationEpochRotation } from "./sharedGroupEpochRotation";

/**
 * Schedules automatic shared-group epoch rotation after membership refresh for
 * every non-personal, non-paused organization whose local directory records the
 * signed-in user as an active admin — without requiring that org to be active.
 */
function scheduleSharedAdminOrgRotationsForMemberships(input: {
  readonly memberships: readonly OrganizationMembership[];
  readonly readModelCoordinator?: OrganizationReadModelCoordinator | undefined;
  readonly runtime: InternalRuntime;
}): void {
  const snapshot = input.runtime.workflowInput();
  const { userId } = snapshot.auth;
  const { domainScope } = snapshot.state;
  const sessionGeneration = input.runtime.sessionGeneration;
  if (
    !userId ||
    !snapshot.auth.isAuthenticated ||
    !snapshot.state.online ||
    snapshot.infra.dbStatus !== "ready"
  ) {
    return;
  }
  const execSql = snapshot.infra.execSql;
  for (const membership of input.memberships) {
    if (membership.isPersonalOrganizationOwner || membership.syncPaused) {
      continue;
    }
    void loadLocalOrganizationDirectoryAndGroups({
      currentUserId: userId,
      execSql,
      organizationId: membership.organizationId,
    })
      .then((local) => {
        const live = input.runtime.workflowInput();
        if (
          input.runtime.sessionGeneration !== sessionGeneration ||
          live.state.domainScope !== domainScope ||
          !local?.directory.currentUser.isOrgAdmin
        ) {
          return;
        }
        return scheduleSharedOrganizationEpochRotation({
          organizationId: membership.organizationId,
          readModelCoordinator: input.readModelCoordinator,
          runtime: input.runtime,
        });
      })
      .catch(() => undefined);
  }
}

export function createSharedOrgRotationPorts(
  runtime: InternalRuntime,
  getReadModelCoordinator: () => OrganizationReadModelCoordinator,
) {
  return {
    onAdminFeedReconciled: (input: {
      readonly organizationId: string;
      readonly readModelCursor: string;
    }) =>
      scheduleSharedOrganizationEpochRotation({
        organizationId: input.organizationId,
        readModelCoordinator: getReadModelCoordinator(),
        readModelCursor: input.readModelCursor,
        runtime,
      }),
    onMembershipsRefreshed: (memberships: readonly OrganizationMembership[]) =>
      scheduleSharedAdminOrgRotationsForMemberships({
        memberships,
        readModelCoordinator: getReadModelCoordinator(),
        runtime,
      }),
  };
}
