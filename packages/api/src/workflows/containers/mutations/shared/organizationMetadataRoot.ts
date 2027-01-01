import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import { organizations } from "@tearleads/api-shared/schema";
import type { ContainerAccessManifestState } from "@tearleads/crypto";
import {
  deriveOrganizationMetadataContainerSystemSlot,
  organizationRosterProfileContainerSystemSlot,
} from "@tearleads/crypto";
import { eq } from "drizzle-orm";
import { ContainerMutationError } from "../errors";
import type { OrganizationBuiltinGrantSubjects } from "../types";

export type { OrganizationBuiltinGrantSubjects };

export async function loadOrganizationBuiltinGrantSubjects(
  executor: DatabaseTransaction,
  organizationId: string,
  cache?: Map<string, OrganizationBuiltinGrantSubjects>,
): Promise<OrganizationBuiltinGrantSubjects | null> {
  const cached = cache?.get(organizationId);
  if (cached) {
    return cached;
  }
  const [organization] = await executor
    .select({
      adminGroupId: organizations.adminGroupId,
      memberGroupId: organizations.memberGroupId,
      rootContainerId: organizations.rootContainerId,
    })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  if (organization) {
    cache?.set(organizationId, organization);
    return organization;
  }
  return null;
}

export async function isOrganizationMetadataRootState(
  state: ContainerAccessManifestState,
): Promise<boolean> {
  return (
    state.systemSlot ===
    (await deriveOrganizationMetadataContainerSystemSlot({
      organizationId: state.organizationId,
    }))
  );
}

export function isOrganizationRosterProfileContainerState(
  state: ContainerAccessManifestState,
): boolean {
  return (
    state.systemSlot ===
    organizationRosterProfileContainerSystemSlot(state.organizationId)
  );
}

/**
 * The reserved metadata and roster-profiles roots never inherit grants or
 * accept extra recipients: each is an independent root granted only to
 * `Admins` (`admin`) and `Members` (`read`), so that every member can read
 * the organization name and decrypt peer names. `name` opens the refusal.
 */
export function assertIndependentSystemRoot(
  organization: OrganizationBuiltinGrantSubjects | null,
  state: ContainerAccessManifestState,
  name: "Organization metadata" | "Organization roster profiles",
): void {
  if (
    !organization ||
    state.parentContainerId !== null ||
    state.directGrants.length !== 2 ||
    !state.directGrants.some(
      (grant) =>
        grant.subjectType === "group" &&
        grant.subjectId === organization.adminGroupId &&
        grant.accessLevel === "admin",
    ) ||
    !state.directGrants.some(
      (grant) =>
        grant.subjectType === "group" &&
        grant.subjectId === organization.memberGroupId &&
        grant.accessLevel === "read",
    )
  ) {
    throw new ContainerMutationError(
      `${name} requires only reserved Admins and Members grants on an independent root`,
      403,
    );
  }
}
