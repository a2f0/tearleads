import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { sqlContainerContentsPersistence as persistence } from "./containerContentsPersistence";

const T_OLD = "2026-01-01T00:00:01.000Z";
const T_SERVER = "2026-01-01T00:00:02.000Z";
const T_LOCAL = "2026-01-01T00:00:05.000Z";

type ExecSql = Awaited<ReturnType<typeof createTestExecSql>>["execSql"];
type SaveOptions = Parameters<typeof persistence.saveContainer>[3];

function makeBaseContainer(id: string, remote = true) {
  return {
    effectiveAccessLevel: "admin" as const,
    icon: null,
    id,
    metadataDocumentId: remote ? `metadata-${id}` : null,
    name: "Folder",
    organizationId: "org-1",
    parentId: "parent-1",
  };
}

function makeBaseRecord(id: string, remote = true) {
  return {
    accessEpoch: 1,
    accessStateHash: remote ? "access-1" : null,
    documentId: remote ? `metadata-${id}` : null,
    id,
    metadataUpdates: "",
    snapshotEndVersion: "",
  };
}

async function seedContainer(
  execSql: ExecSql,
  id: string,
  options: SaveOptions,
  remote = true,
) {
  await persistence.saveContainer(
    execSql,
    makeBaseContainer(id, remote),
    makeBaseRecord(id, remote),
    options,
  );
  const state = await persistence.loadContainerMetadataState(execSql, id);
  if (!state?.record) throw new Error(`Expected stored container ${id}`);
  return { container: state.container, record: state.record };
}

function queueUpdate(execSql: ExecSql, containerId: string, label: string) {
  return persistence.enqueuePendingUpdate(execSql, {
    containerId,
    partialEndVersionVector: "",
    partialStartVersionVector: "",
    updateData: label,
  });
}

test("server container acknowledgements settle localUpdatedAt instead of stamping wall clock", async () => {
  const { close, execSql } = await createTestExecSql("clock-server-ack-clean");
  try {
    await persistence.ensureSchema(execSql);
    const id = "share-clean";
    const current = await seedContainer(execSql, id, {
      localUpdatedAt: T_OLD,
      serverTimestamps: { createdAt: T_OLD, updatedAt: T_OLD },
    });

    expect(
      await persistence.commitMetadataMutation(execSql, {
        acceptedPendingUpdateIds: [],
        container: current.container,
        expectedContainer: current.container,
        expectedRecord: current.record,
        record: {
          ...current.record,
          accessEpoch: 2,
          accessStateHash: "access-2",
        },
        saveOptions: {
          serverTimestamps: { createdAt: T_OLD, updatedAt: T_SERVER },
        },
        settleAcceptedPendingOnConflict: false,
      }),
    ).toMatchObject({
      committed: true,
      container: { localUpdatedAt: T_SERVER, serverUpdatedAt: T_SERVER },
    });

    // Duplicate share with no updatedAt keeps the existing server clock.
    const afterShare = await persistence.loadContainerMetadataState(
      execSql,
      id,
    );
    if (!afterShare?.record) throw new Error("Expected shared container");
    expect(
      await persistence.commitMetadataMutation(execSql, {
        acceptedPendingUpdateIds: [],
        container: afterShare.container,
        expectedContainer: afterShare.container,
        expectedRecord: afterShare.record,
        record: afterShare.record,
        saveOptions: { serverTimestamps: { createdAt: T_OLD } },
        settleAcceptedPendingOnConflict: false,
      }),
    ).toMatchObject({
      committed: true,
      container: { localUpdatedAt: T_SERVER, serverUpdatedAt: T_SERVER },
    });
  } finally {
    close();
  }
});

test.each(["metadata", "move"] as const)(
  "server container acknowledgement preserves a newer localUpdatedAt while %s work is pending",
  async (pendingKind) => {
    const { close, execSql } = await createTestExecSql(
      `clock-server-ack-pending-${pendingKind}`,
    );
    try {
      await persistence.ensureSchema(execSql);
      const id = `pending-${pendingKind}`;
      const current = await seedContainer(execSql, id, {
        localUpdatedAt: T_LOCAL,
        serverTimestamps: { createdAt: T_OLD, updatedAt: T_OLD },
        ...(pendingKind === "move"
          ? {
              moveIntent: {
                parentContainerId: "parent-1",
                previousParentContainerId: "parent-0",
              },
            }
          : {}),
      });
      if (pendingKind === "metadata") {
        await queueUpdate(execSql, id, "pending-rename");
      }

      // Even if a pre-transaction scan passed T_SERVER, the live check keeps T_LOCAL.
      expect(
        await persistence.commitMetadataMutation(execSql, {
          acceptedPendingUpdateIds: [],
          container: current.container,
          expectedContainer: current.container,
          expectedRecord: current.record,
          record: {
            ...current.record,
            accessEpoch: 2,
            accessStateHash: "access-2",
          },
          saveOptions: {
            localUpdatedAt: T_SERVER,
            serverTimestamps: { createdAt: T_OLD, updatedAt: T_SERVER },
          },
          settleAcceptedPendingOnConflict: false,
        }),
      ).toMatchObject({
        committed: true,
        container: { localUpdatedAt: T_LOCAL, serverUpdatedAt: T_SERVER },
      });
    } finally {
      close();
    }
  },
);

test("server acknowledgement ignores a stale pre-scan localUpdatedAt once queued work has settled", async () => {
  const { close, execSql } = await createTestExecSql("clock-stale-prescan");
  try {
    await persistence.ensureSchema(execSql);
    const current = await seedContainer(execSql, "stale-prescan", {
      localUpdatedAt: T_LOCAL,
      serverTimestamps: { createdAt: T_OLD, updatedAt: T_OLD },
    });
    expect(
      await persistence.commitMetadataMutation(execSql, {
        acceptedPendingUpdateIds: [],
        container: current.container,
        expectedContainer: current.container,
        expectedRecord: current.record,
        record: current.record,
        saveOptions: {
          localUpdatedAt: T_LOCAL,
          serverTimestamps: { createdAt: T_OLD, updatedAt: T_SERVER },
        },
        settleAcceptedPendingOnConflict: false,
      }),
    ).toMatchObject({
      committed: true,
      container: { localUpdatedAt: T_SERVER, serverUpdatedAt: T_SERVER },
    });
  } finally {
    close();
  }
});

test("seeded create settlement clamps a faster client clock when no other local work remains", async () => {
  const { close, execSql } = await createTestExecSql("clock-create-settle");
  try {
    await persistence.ensureSchema(execSql);
    const id = "created-clean";
    const current = await seedContainer(
      execSql,
      id,
      {
        createIntent: { parentContainerId: "parent-1" },
        localUpdatedAt: T_LOCAL,
      },
      false,
    );
    const seedId = await queueUpdate(execSql, id, "initial-seed");
    const [intent] = await persistence.listPendingCreateIntents(execSql);
    if (!intent) throw new Error("Expected pending create intent");

    expect(
      await persistence.commitMetadataMutation(execSql, {
        acceptedPendingUpdateIds: [seedId],
        container: {
          ...current.container,
          metadataDocumentId: `metadata-${id}`,
        },
        createIntentSettlement: {
          containerId: id,
          expectedIntentId: intent.id,
          expectedUpdatedAt: intent.updatedAt,
          remoteContainerId: id,
          remoteMetadataAccessStateHash: "access-1",
          remoteMetadataDocumentId: `metadata-${id}`,
          supersededMovePreviousParentId: "parent-1",
        },
        expectedContainer: current.container,
        expectedRecord: current.record,
        preserveDurableStructureWhenPending: true,
        record: {
          ...current.record,
          accessStateHash: "access-1",
          documentId: `metadata-${id}`,
        },
        saveOptions: {
          committedSeedUpdateId: seedId,
          serverTimestamps: { createdAt: T_SERVER, updatedAt: T_SERVER },
        },
        settleAcceptedPendingOnConflict: true,
      }),
    ).toMatchObject({
      committed: true,
      createIntentSettled: true,
      container: {
        localUpdatedAt: T_SERVER,
        parentId: "parent-1",
        serverUpdatedAt: T_SERVER,
      },
    });
  } finally {
    close();
  }
});

test("create settlement preserves parentId and localUpdatedAt when a concurrent move converts to a move intent", async () => {
  const { close, execSql } = await createTestExecSql("clock-create-moved");
  try {
    await persistence.ensureSchema(execSql);
    const id = "created-moved";
    const initial = await seedContainer(
      execSql,
      id,
      {
        createIntent: { parentContainerId: "parent-1" },
        localUpdatedAt: T_OLD,
      },
      false,
    );
    const seedId = await queueUpdate(execSql, id, "initial-seed");
    const [initialIntent] = await persistence.listPendingCreateIntents(execSql);
    if (!initialIntent) throw new Error("Expected initial create intent");

    await persistence.saveContainer(
      execSql,
      { ...initial.container, parentId: "parent-2" },
      initial.record,
      {
        createIntent: { parentContainerId: "parent-2" },
        localUpdatedAt: T_LOCAL,
      },
    );
    const afterMove = await persistence.loadContainerMetadataState(execSql, id);
    if (!afterMove?.record) throw new Error("Expected container after move");

    expect(
      await persistence.commitMetadataMutation(execSql, {
        acceptedPendingUpdateIds: [seedId],
        container: {
          ...afterMove.container,
          metadataDocumentId: `metadata-${id}`,
          parentId: "parent-1",
        },
        createIntentSettlement: {
          containerId: id,
          expectedIntentId: initialIntent.id,
          expectedUpdatedAt: initialIntent.updatedAt,
          remoteContainerId: id,
          remoteMetadataAccessStateHash: "access-1",
          remoteMetadataDocumentId: `metadata-${id}`,
          supersededMovePreviousParentId: "parent-1",
        },
        expectedContainer: afterMove.container,
        expectedRecord: afterMove.record,
        preserveDurableStructureWhenPending: true,
        record: {
          ...afterMove.record,
          accessStateHash: "access-1",
          documentId: `metadata-${id}`,
        },
        saveOptions: {
          committedSeedUpdateId: seedId,
          serverTimestamps: { createdAt: T_SERVER, updatedAt: T_SERVER },
        },
        settleAcceptedPendingOnConflict: true,
      }),
    ).toMatchObject({
      committed: true,
      createIntentSettled: true,
      container: {
        localUpdatedAt: T_LOCAL,
        parentId: "parent-2",
        serverUpdatedAt: T_SERVER,
      },
    });
    expect(await persistence.listUnsyncedMoveIntents(execSql)).toMatchObject([
      {
        containerId: id,
        parentContainerId: "parent-2",
        previousParentContainerId: "parent-1",
      },
    ]);
  } finally {
    close();
  }
});

test("conflict and superseded pending update settlement clamp localUpdatedAt only when no work remains", async () => {
  const { close, execSql } = await createTestExecSql("clock-conflict-settle");
  try {
    await persistence.ensureSchema(execSql);
    const id = "conflict-clean";
    const loaded = await seedContainer(execSql, id, {
      localUpdatedAt: T_LOCAL,
      serverTimestamps: { createdAt: T_OLD, updatedAt: T_SERVER },
    });
    const updateId = await queueUpdate(execSql, id, "accepted-update");

    expect(
      await persistence.commitMetadataMutation(execSql, {
        acceptedPendingUpdateIds: [updateId],
        container: loaded.container,
        expectedContainer: loaded.container,
        expectedRecord: { ...loaded.record, lastCommitLsn: "0/99" },
        record: { ...loaded.record, lastCommitLsn: "0/100" },
        settleAcceptedPendingOnConflict: true,
      }),
    ).toMatchObject({
      committed: false,
      currentState: {
        container: { localUpdatedAt: T_SERVER, serverUpdatedAt: T_SERVER },
      },
    });
    expect(
      await persistence.loadContainerMetadataState(execSql, id),
    ).toMatchObject({
      container: { localUpdatedAt: T_SERVER, serverUpdatedAt: T_SERVER },
    });

    const requeued = await seedContainer(execSql, id, {
      localUpdatedAt: T_LOCAL,
      serverTimestamps: { createdAt: T_OLD, updatedAt: T_SERVER },
    });
    const firstId = await queueUpdate(execSql, id, "first");
    const secondId = await queueUpdate(execSql, id, "second");

    const partial = await persistence.settleAcceptedMetadataPendingUpdates(
      execSql,
      {
        containerId: id,
        expectedRecord: requeued.record,
        pendingUpdateIds: [firstId],
      },
    );
    expect(partial?.container.localUpdatedAt).toBe(T_LOCAL);

    const drained = await persistence.settleAcceptedMetadataPendingUpdates(
      execSql,
      {
        containerId: id,
        expectedRecord: requeued.record,
        pendingUpdateIds: [secondId],
      },
    );
    expect(drained?.container.localUpdatedAt).toBe(T_SERVER);
  } finally {
    close();
  }
});

test("create adoption via markCreateIntentRevisionSynced clamps localUpdatedAt only when no work remains", async () => {
  const { close, execSql } = await createTestExecSql("clock-create-adoption");
  try {
    await persistence.ensureSchema(execSql);
    await seedContainer(execSql, "adopted-clean", {
      createIntent: { parentContainerId: "parent-1" },
      localUpdatedAt: T_LOCAL,
      serverTimestamps: { createdAt: T_OLD, updatedAt: T_SERVER },
    });
    await seedContainer(execSql, "adopted-with-seed", {
      createIntent: { parentContainerId: "parent-1" },
      localUpdatedAt: T_LOCAL,
      serverTimestamps: { createdAt: T_OLD, updatedAt: T_SERVER },
    });
    await queueUpdate(execSql, "adopted-with-seed", "kept-seed");
    const intents = await persistence.listPendingCreateIntents(execSql);

    for (const [id, expectedLocalUpdatedAt] of [
      ["adopted-clean", T_SERVER],
      ["adopted-with-seed", T_LOCAL],
    ] as const) {
      const intent = intents.find((item) => item.containerId === id);
      if (!intent) throw new Error(`Expected pending create intent for ${id}`);
      expect(
        await persistence.markCreateIntentRevisionSynced(execSql, {
          containerId: id,
          createdParentContainerId: "parent-1",
          desiredParentContainerId: "parent-1",
          expectedIntentId: intent.id,
          expectedUpdatedAt: intent.updatedAt,
          remoteContainerId: id,
          remoteMetadataAccessStateHash: "access-1",
          remoteMetadataDocumentId: `metadata-${id}`,
          stillCurrent: () => true,
          supersededMovePreviousParentId: "parent-1",
        }),
      ).toBe(true);
      expect(
        await persistence.loadContainerMetadataState(execSql, id),
      ).toMatchObject({
        container: {
          localUpdatedAt: expectedLocalUpdatedAt,
          serverUpdatedAt: T_SERVER,
        },
      });
    }
  } finally {
    close();
  }
});
