import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { sqlContainerContentsPersistence as persistence } from "./containerContentsPersistence";

const T_OLD = "2026-01-01T00:00:01.000Z";
const T_SERVER = "2026-01-01T00:00:02.000Z";
const T_LOCAL = "2026-01-01T00:00:05.000Z";

type ExecSql = Awaited<ReturnType<typeof createTestExecSql>>["execSql"];
type SaveOptions = Parameters<typeof persistence.saveContainer>[3];

async function seedMovedContainer(
  execSql: ExecSql,
  id: string,
  options: SaveOptions,
) {
  await persistence.saveContainer(
    execSql,
    {
      effectiveAccessLevel: "admin",
      icon: null,
      id,
      metadataDocumentId: `metadata-${id}`,
      name: "Folder",
      organizationId: "org-1",
      parentId: "parent-2",
    },
    {
      accessEpoch: 1,
      accessStateHash: "access-1",
      documentId: `metadata-${id}`,
      id,
      metadataUpdates: "",
      snapshotEndVersion: "",
    },
    options,
  );
  const state = await persistence.loadContainerMetadataState(execSql, id);
  if (!state?.record) throw new Error(`Expected stored container ${id}`);
  return { container: state.container, record: state.record };
}

test("moveIntentSettlement clamps a faster local clock when clean and keeps it when metadata work remains", async () => {
  const { close, execSql } = await createTestExecSql("clock-move-settle");
  try {
    await persistence.ensureSchema(execSql);
    for (const [id, withPendingMeta, expectedClock] of [
      ["move-clean", false, T_SERVER],
      ["move-with-meta", true, T_LOCAL],
    ] as const) {
      const current = await seedMovedContainer(execSql, id, {
        localUpdatedAt: T_LOCAL,
        moveIntent: {
          parentContainerId: "parent-2",
          previousParentContainerId: "parent-1",
        },
        serverTimestamps: { createdAt: T_OLD, updatedAt: T_OLD },
      });
      if (withPendingMeta) {
        await persistence.enqueuePendingUpdate(execSql, {
          containerId: id,
          partialEndVersionVector: "",
          partialStartVersionVector: "",
          updateData: "pending-rename",
        });
      }
      const intents = await persistence.listUnsyncedMoveIntents(execSql);
      const intent = intents.find((item) => item.containerId === id);
      if (!intent) throw new Error(`Expected move intent for ${id}`);

      expect(
        await persistence.commitMetadataMutation(execSql, {
          acceptedPendingUpdateIds: [],
          container: { ...current.container, parentId: "parent-2" },
          expectedContainer: current.container,
          expectedRecord: current.record,
          moveIntentSettlement: {
            containerId: id,
            expectedIntentId: intent.id,
            expectedUpdatedAt: intent.updatedAt,
          },
          record: current.record,
          saveOptions: {
            serverTimestamps: { createdAt: T_OLD, updatedAt: T_SERVER },
          },
          settleAcceptedPendingOnConflict: false,
        }),
      ).toMatchObject({
        committed: true,
        moveIntentSettled: true,
        container: {
          localUpdatedAt: expectedClock,
          parentId: "parent-2",
          serverUpdatedAt: T_SERVER,
        },
      });
    }
  } finally {
    close();
  }
});

test("abandonMoveIntentRevision clamps localUpdatedAt only when no work remains", async () => {
  const { close, execSql } = await createTestExecSql("clock-move-abandon");
  try {
    await persistence.ensureSchema(execSql);
    for (const [id, withPendingMeta, expectedClock] of [
      ["abandon-clean", false, T_SERVER],
      ["abandon-with-meta", true, T_LOCAL],
    ] as const) {
      await seedMovedContainer(execSql, id, {
        localUpdatedAt: T_LOCAL,
        moveIntent: {
          parentContainerId: "parent-2",
          previousParentContainerId: "parent-1",
        },
        serverTimestamps: { createdAt: T_OLD, updatedAt: T_SERVER },
      });
      if (withPendingMeta) {
        await persistence.enqueuePendingUpdate(execSql, {
          containerId: id,
          partialEndVersionVector: "",
          partialStartVersionVector: "",
          updateData: "pending-rename",
        });
      }
      const intents = await persistence.listUnsyncedMoveIntents(execSql);
      const intent = intents.find((item) => item.containerId === id);
      if (!intent) throw new Error(`Expected move intent for ${id}`);

      expect(
        await persistence.abandonMoveIntentRevision(execSql, {
          containerId: id,
          expectedIntentId: intent.id,
          expectedUpdatedAt: intent.updatedAt,
          previousParentContainerId: "parent-1",
          stillCurrent: () => true,
        }),
      ).toBe(true);
      expect(
        await persistence.loadContainerMetadataState(execSql, id),
      ).toMatchObject({
        container: {
          localUpdatedAt: expectedClock,
          parentId: "parent-1",
          serverUpdatedAt: T_SERVER,
        },
      });
    }
  } finally {
    close();
  }
});
