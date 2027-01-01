import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import type {
  ContainerDirectGrant,
  VerifiedContainerAccessManifest,
} from "@tearleads/crypto";
import { listUsersReachableFromCurrentPrincipal } from "../../../organizations/principalReachability";
import { pruneRegainedAccessTombstones } from "../../../regainedAccessTombstones";

function directGrantKey(
  grant: Pick<ContainerDirectGrant, "subjectId" | "subjectType">,
): string {
  return `${grant.subjectType}:${grant.subjectId}`;
}

/** The direct grants of `manifest` whose subject has none in `other`. */
export function directGrantsMissingFrom(
  other: VerifiedContainerAccessManifest,
  manifest: VerifiedContainerAccessManifest,
): ContainerDirectGrant[] {
  const otherKeys = new Set(other.state.directGrants.map(directGrantKey));
  return manifest.state.directGrants.filter(
    (grant) => !otherKeys.has(directGrantKey(grant)),
  );
}

async function addedGrantUserIds(input: {
  readonly executor: DatabaseTransaction;
  readonly manifest: VerifiedContainerAccessManifest;
  readonly previousManifest: VerifiedContainerAccessManifest;
}): Promise<string[]> {
  const userIds = new Set<string>();

  for (const grant of directGrantsMissingFrom(
    input.previousManifest,
    input.manifest,
  )) {
    if (grant.subjectType === "user") {
      userIds.add(grant.subjectId);
      continue;
    }
    // Managed grants resolve members from the CURRENT projection, not the
    // manifest's referenced head: the head can lag membership, and access
    // resolution follows current policy — the gained-user set must match
    // what that resolution will actually admit.
    for (const userId of await listUsersReachableFromCurrentPrincipal({
      executor: input.executor,
      principalId: grant.subjectId,
      principalType: grant.subjectType,
    })) {
      userIds.add(userId);
    }
  }

  return Array.from(userIds);
}

/**
 * The mirror of persistAccessRevocationTombstones: a grant that gives users
 * (back) readable access must prune their stale access_revoked tombstones,
 * or the lane page keeps serving the old tombstone alongside the restored
 * item and the client's last-writer filter suppresses the container forever
 * (a grant advances no container timestamp).
 */
export async function pruneAccessGrantTombstones(input: {
  readonly executor: DatabaseTransaction;
  readonly manifest: VerifiedContainerAccessManifest;
  readonly previousManifest: VerifiedContainerAccessManifest | null;
}): Promise<void> {
  const { executor, manifest, previousManifest } = input;
  if (
    manifest.event.event.eventType !== "container.grant" ||
    previousManifest === null
  ) {
    return;
  }

  const gainedUserIds = await addedGrantUserIds({
    executor,
    manifest,
    previousManifest,
  });
  if (gainedUserIds.length === 0) {
    return;
  }

  // Access gained through this grant reaches the granted container and its
  // local descendants; the prune intersects the gained users' tombstones
  // with that subtree.
  await pruneRegainedAccessTombstones({
    executor,
    organizationId: manifest.state.organizationId,
    userIds: gainedUserIds,
    withinSubtreesOf: [manifest.state.containerId],
  });
}
