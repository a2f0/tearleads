import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import { organizations } from "@tearleads/api-shared/schema";
import type { ContainerAccessManifestState } from "@tearleads/crypto";
import {
  deriveOrganizationMetadataContainerSystemSlot,
  organizationRosterProfileContainerSystemSlot,
} from "@tearleads/validators/containerSystemSlot";
import { eq } from "drizzle-orm";
import { ContainerMutationError } from "../errors";
import type { OrganizationBuiltinGrantSubjects } from "../types";

export type { OrganizationBuiltinGrantSubjects };

export async function loadOrganizationBuiltinGrantSubjects(
  executor: DatabaseTransaction,
  organizationId: string,
  cache?: Map<string, OrganizationBuiltinGrantSubjects | null>,
): Promise<OrganizationBuiltinGrantSubjects | null> {
  if (cache?.has(organizationId)) {
    return cache.get(organizationId) ?? null;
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
  const resolved = organization ?? null;
  cache?.set(organizationId, resolved);
  return resolved;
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

/** The reserved metadata root never inherits grants or accepts extra recipients. */
export function assertOrganizationMetadataRoot(
  organization: OrganizationBuiltinGrantSubjects | null,
  state: ContainerAccessManifestState,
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
      "Organization metadata requires only reserved Admins and Members grants on an independent root",
      403,
    );
  }
}

/**
 * The reserved roster-profile container stays under the organization root
 * without non-Admins direct grants. Grants placed on the organization root
 * still inherit down the container tree; container `admin` access governs
 * listing bound roster profiles.
 */
export function assertOrganizationRosterProfileContainer(
  organization: OrganizationBuiltinGrantSubjects | null,
  state: ContainerAccessManifestState,
): void {
  if (
    !organization ||
    state.parentContainerId !== organization.rootContainerId ||
    state.directGrants.some(
      (grant) =>
        grant.subjectType !== "group" ||
        grant.subjectId !== organization.adminGroupId ||
        grant.accessLevel !== "admin",
    )
  ) {
    throw new ContainerMutationError(
      "Organization roster profiles container must stay under the organization root without non-Admins direct grants",
      403,
    );
  }
}
