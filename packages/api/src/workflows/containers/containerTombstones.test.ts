import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { containerSyncTombstones } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import { upsertContainerTombstones } from "./containerTombstones";

test("a tombstone keeps its root visibility and takes the rest from the last removal", async () => {
  const containerId = crypto.randomUUID();
  const organizationId = crypto.randomUUID();
  const parentId = crypto.randomUUID();
  const [shown, hidden] = [crypto.randomUUID(), crypto.randomUUID()];
  const record = (
    removal: Pick<
      Parameters<typeof upsertContainerTombstones>[1]["removal"],
      "depth" | "parentId" | "reason" | "updatedAt"
    >,
    visibleTo: readonly string[],
  ) =>
    db.transaction((tx) =>
      upsertContainerTombstones(tx, {
        containerId,
        removal: { ...removal, organizationId },
        rootDiscoveryVisible: (userId) => visibleTo.includes(userId),
        userIds: [shown, hidden],
      }),
    );
  const revokedAt = new Date("2026-01-01T00:00:00.000Z");
  await record(
    {
      depth: 0,
      parentId: null,
      reason: "access_revoked",
      updatedAt: revokedAt,
    },
    [shown],
  );
  const deletion = {
    depth: 2,
    parentId,
    reason: "deleted" as const,
    updatedAt: new Date("2026-01-02T00:00:00.000Z"),
  };
  await record(deletion, []);

  const rows = await db
    .select()
    .from(containerSyncTombstones)
    .where(eq(containerSyncTombstones.containerId, containerId));
  expect(rows).toHaveLength(2);
  for (const userId of [shown, hidden]) {
    expect(rows.find((row) => row.userId === userId)).toMatchObject({
      ...deletion,
      organizationId,
      rootDiscoveryVisible: userId === shown,
    });
  }
});
