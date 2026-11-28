import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import { organizations } from "@tearleads/api-shared/schema";
import type {
  ContainerAccessManifestState,
  ContainerDirectGrant,
  VerifiedContainerAccessManifest,
} from "@tearleads/crypto";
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

function nonCompliantRosterProfileDirectGrantKeys(
  organization: OrganizationBuiltinGrantSubjects,
  directGrants: readonly ContainerDirectGrant[],
): string[] {
  return directGrants.flatMap((grant) =>
    grant.subjectType === "group" &&
    grant.subjectId === organization.adminGroupId &&
    grant.accessLevel === "admin"
      ? []
      : [`${grant.subjectType}:${grant.subjectId}:${grant.accessLevel}`],
  );
}

function isRosterProfileComplianceRevoke(input: {
  readonly manifest: VerifiedContainerAccessManifest;
  readonly organization: OrganizationBuiltinGrantSubjects;
  readonly previousManifest: VerifiedContainerAccessManifest | null;
}): boolean {
  const { manifest, organization, previousManifest } = input;
  if (
    manifest.event.event.eventType !== "container.revoke" ||
    previousManifest === null ||
    previousManifest.state.parentContainerId !== organization.rootContainerId
  ) {
    return false;
  }
  const previousKeys = new Set(
    nonCompliantRosterProfileDirectGrantKeys(
      organization,
      previousManifest.state.directGrants,
    ),
  );
  const nextKeys = nonCompliantRosterProfileDirectGrantKeys(
    organization,
    manifest.state.directGrants,
  );
  // A container.revoke removes one grant per mutation; allowing any revoke
  // that strictly shrinks the non-compliant set prevents containers with
  // multiple pre-policy stray grants from wedging permanently.
  return (
    nextKeys.length < previousKeys.size &&
    nextKeys.every((key) => previousKeys.has(key))
  );
}

/**
 * The reserved roster-profile container stays under the organization root
 * with no direct grants other than the Admins group at admin. Grants placed
 * on the organization root still inherit down the container tree; container
 * `admin` access governs listing bound roster profiles.
 */
export function assertOrganizationRosterProfileContainer(
  organization: OrganizationBuiltinGrantSubjects | null,
  manifest: VerifiedContainerAccessManifest,
  previousManifest: VerifiedContainerAccessManifest | null,
): void {
  const { state } = manifest;
  if (
    !organization ||
    state.parentContainerId !== organization.rootContainerId
  ) {
    throw new ContainerMutationError(
      "Organization roster profiles container must stay under the organization root with no direct grants other than the Admins group at admin",
      403,
    );
  }
  const nextNonCompliant = nonCompliantRosterProfileDirectGrantKeys(
    organization,
    state.directGrants,
  );
  if (
    nextNonCompliant.length === 0 ||
    isRosterProfileComplianceRevoke({
      manifest,
      organization,
      previousManifest,
    })
  ) {
    return;
  }
  throw new ContainerMutationError(
    "Organization roster profiles container must stay under the organization root with no direct grants other than the Admins group at admin",
    403,
  );
}
