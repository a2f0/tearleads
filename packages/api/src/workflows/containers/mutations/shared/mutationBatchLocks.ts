import type { VerifiedContainerAccessManifest } from "@tearleads/crypto";
import { uniqueSortedStrings } from "../../../../utils/array";
import { lockOrganizationReadModelHeadForUpdateInTransaction } from "../../../organizations/readModel/readModelChanges";
import { lockAndFindMissingGroupReferencesInTransaction } from "../../../principals/groupReferenceLock";
import { ContainerMutationError } from "../errors";
import type { ContainerMutationContext } from "../types";

export interface PrelockedContainerMutationBatchScope {
  readonly groupIds: Set<string>;
  readonly organizationIds: Set<string>;
}

interface ContainerMutationBatchLockPlan {
  readonly groupIds: readonly string[];
  readonly organizationIds: readonly string[];
}

const prelockedBatchScopeByContext = new WeakMap<
  ContainerMutationContext,
  PrelockedContainerMutationBatchScope
>();

/** Stable lock keys; callers acquire every group before any organization. */
export function planContainerMutationBatchLocks(input: {
  readonly groupIds: Iterable<string>;
  readonly organizationIds: Iterable<string>;
}): ContainerMutationBatchLockPlan {
  return {
    groupIds: uniqueSortedStrings(input.groupIds),
    organizationIds: uniqueSortedStrings(input.organizationIds),
  };
}

export function containerGroupReferenceIds(
  manifest: VerifiedContainerAccessManifest,
): string[] {
  return manifest.state.directGrants.flatMap((grant) =>
    grant.subjectType === "group" ? [grant.subjectId] : [],
  );
}

export function getPrelockedBatchScope(
  context: ContainerMutationContext,
): PrelockedContainerMutationBatchScope | undefined {
  return prelockedBatchScopeByContext.get(context);
}

export function hasPrelockedBatchScope(
  context: ContainerMutationContext,
): boolean {
  return prelockedBatchScopeByContext.has(context);
}

export function setPrelockedBatchScope(
  context: ContainerMutationContext,
  scope: PrelockedContainerMutationBatchScope,
): void {
  prelockedBatchScopeByContext.set(context, scope);
}

export async function lockVerifiedBatchScope(
  context: ContainerMutationContext,
  scope: PrelockedContainerMutationBatchScope,
): Promise<void> {
  const lockPlan = planContainerMutationBatchLocks(scope);
  const missingGroupIds = await lockAndFindMissingGroupReferencesInTransaction(
    context.executor,
    lockPlan.groupIds,
  );
  if (missingGroupIds.length > 0) {
    throw new ContainerMutationError(
      "Container manifest references a missing group",
      409,
    );
  }

  for (const organizationId of lockPlan.organizationIds) {
    const headLocked =
      await lockOrganizationReadModelHeadForUpdateInTransaction(
        context.executor,
        organizationId,
      );
    if (!headLocked) {
      throw new Error("Organization read-model cursor head is missing");
    }
  }
}

export function assertMutationWithinPrelockedScope(
  scope: PrelockedContainerMutationBatchScope,
  manifest: VerifiedContainerAccessManifest,
): void {
  if (
    !scope.organizationIds.has(manifest.state.organizationId) ||
    containerGroupReferenceIds(manifest).some(
      (groupId) => !scope.groupIds.has(groupId),
    )
  ) {
    throw new ContainerMutationError(
      "Container mutation escaped its prelocked batch scope",
      409,
    );
  }
}

/**
 * Locks a known group + organization batch scope in canonical group ->
 * organization order without pre-loading every mutation payload into RAM.
 * Every mutation executed under this context still verifies its full signed
 * artifacts and asserts membership in this locked scope.
 */
export async function prelockKnownContainerMutationBatchScope(
  context: ContainerMutationContext,
  scope: {
    readonly groupIds: readonly string[];
    readonly organizationIds: readonly string[];
  },
): Promise<void> {
  if (hasPrelockedBatchScope(context)) {
    throw new Error("Container mutation context already has a prelocked batch");
  }
  const batchScope: PrelockedContainerMutationBatchScope = {
    groupIds: new Set(scope.groupIds),
    organizationIds: new Set(scope.organizationIds),
  };
  await lockVerifiedBatchScope(context, batchScope);
  setPrelockedBatchScope(context, batchScope);
}

/** Locks a newly provisioned org and reserved groups once (#3396). */
export async function prelockProvisionedOrganizationScope(
  context: ContainerMutationContext,
  scope: {
    readonly groupIds: readonly string[];
    readonly organizationId: string;
  },
): Promise<void> {
  await prelockKnownContainerMutationBatchScope(context, {
    groupIds: scope.groupIds,
    organizationIds: [scope.organizationId],
  });
}
