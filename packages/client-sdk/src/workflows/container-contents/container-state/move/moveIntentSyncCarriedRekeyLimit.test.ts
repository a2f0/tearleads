import { expect, test } from "bun:test";
import { ContainerCarriedRekeyLimitError } from "../../../../data/containers/shared/containerPathLimits";
import { defaultContainerContentsPersistence } from "../../containerPersistence";
import { createTestContainerState } from "../containerState.testFixtures";
import type { ContainerMoveIntentSyncState } from "../types";
import { syncPendingContainerMoveIntents } from "./moveIntentSync";
import {
  createMoveIntentSyncState,
  type MoveIntentError,
  moveIntentRecord,
} from "./moveIntentSync.testFixtures";

test("a queued container move refused for the carried-rekey cap is abandoned and restores its previous parent", async () => {
  const abandonedRevisions: unknown[] = [];
  const errors: MoveIntentError[] = [];
  let snapshotUpdates = 0;

  const child = createTestContainerState({ id: "child", parentId: "parent" });
  const parent = createTestContainerState({ id: "parent", parentId: "root" });
  const containersById = new Map([
    ["child", child],
    ["parent", parent],
  ]);

  const persistence: ContainerMoveIntentSyncState["persistence"] = {
    ...defaultContainerContentsPersistence,
    abandonMoveIntentRevision: async (_execSql, input) => {
      abandonedRevisions.push(input);
      return true;
    },
    listUnsyncedMoveIntents: async () => [
      moveIntentRecord({
        containerId: "child",
        id: "intent-cap",
        parentContainerId: "parent",
        previousParentContainerId: "root",
      }),
    ],
    recordMoveIntentError: async (_execSql, error) => {
      errors.push(error);
    },
  };

  const movedCount = await syncPendingContainerMoveIntents({
    acceptedMoveRetry: { arm: () => {}, resume: () => {} },
    host: {
      persistContainerState: async () => {
        throw new Error("unexpected persist");
      },
      updateSnapshot: () => {
        snapshotUpdates += 1;
      },
    },
    isCreatePending: () => false,
    isCurrent: () => true,
    isRemoteSyncBlocked: () => false,
    requestRemoteReconciliation: () => {},
    state: createMoveIntentSyncState({
      containersById,
      persistence,
      projectionError: new ContainerCarriedRekeyLimitError(),
    }),
  });

  expect(movedCount).toBe(0);
  expect(errors).toEqual([]);
  expect(abandonedRevisions).toEqual([
    expect.objectContaining({
      containerId: "child",
      expectedIntentId: "intent-cap",
      previousParentContainerId: "root",
    }),
  ]);
  expect(child.container.parentId).toBe("root");
  expect(snapshotUpdates).toBe(1);
});
