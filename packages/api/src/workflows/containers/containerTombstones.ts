import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import { containerSyncTombstones } from "@tearleads/api-shared/schema";
import { sql } from "drizzle-orm";

/** What the tombstones of one removal share, whoever they are for. */
interface ContainerRemoval {
  readonly depth: number;
  readonly organizationId: string;
  readonly parentId: string | null;
  readonly reason: "access_revoked" | "deleted";
  readonly updatedAt: Date;
}

/**
 * Records that `containerId` is gone for each of `userIds`. One that root
 * discovery already showed a user stays visible there.
 */
export async function upsertContainerTombstones(
  executor: DatabaseTransaction,
  input: {
    readonly containerId: string;
    readonly removal: ContainerRemoval;
    readonly rootDiscoveryVisible: (userId: string) => boolean;
    readonly userIds: readonly string[];
  },
): Promise<void> {
  if (input.userIds.length === 0) return;
  await executor
    .insert(containerSyncTombstones)
    .values(
      input.userIds.map((userId) => ({
        ...input.removal,
        containerId: input.containerId,
        rootDiscoveryVisible: input.rootDiscoveryVisible(userId),
        userId,
      })),
    )
    .onConflictDoUpdate({
      target: [
        containerSyncTombstones.userId,
        containerSyncTombstones.containerId,
      ],
      set: {
        ...input.removal,
        rootDiscoveryVisible: sql`${containerSyncTombstones.rootDiscoveryVisible} or excluded.root_discovery_visible`,
      },
    });
}
