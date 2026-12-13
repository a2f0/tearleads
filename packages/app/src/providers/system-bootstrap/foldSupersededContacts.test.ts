import { expect, mock, test } from "bun:test";
import type {
  ContainerContentsStore,
  ContainerNode,
  Tearleads,
} from "@tearleads/client-sdk";
import {
  accountNode,
  localNode,
  V1_SLOT,
  V2_SLOT,
} from "./contactsSlot.testUtils";
import { foldOrDrainSupersededContacts } from "./migrateLocalLegacyContacts";

/**
 * A superseded local copy beside the account's folder. `move` is what the
 * store answers a move with: the folder it folded the copy into, the copy
 * itself when it moved without folding, or null. The copy holds no
 * documents, so a drain of it finds nothing left and reports it drained.
 */
function supersede(input: {
  readonly activeNode: ContainerNode;
  readonly legacyNode: ContainerNode;
  readonly move: "folds" | "moves" | "refused";
}) {
  const answers = {
    folds: input.activeNode,
    moves: { ...input.legacyNode, systemSlot: V2_SLOT },
    refused: null,
  };
  const reslotLocalSystemContainer = mock(
    async (
      ..._args: Parameters<ContainerContentsStore["reslotLocalSystemContainer"]>
    ) => answers[input.move],
  );
  const drainedContainers: string[] = [];
  const tearleads = {
    containerContents: {
      documentQueries: () => ({
        listContainerDocumentSidebarWindow: async (query: {
          containerId: string;
        }) => {
          drainedContainers.push(query.containerId);
          return { rows: [], totalCount: 0 };
        },
      }),
    },
  } as unknown as Tearleads;
  const settled = foldOrDrainSupersededContacts({
    activeNode: input.activeNode,
    currentSlot: V2_SLOT,
    isCurrent: () => true,
    legacyNode: input.legacyNode,
    signingFingerprint: "fingerprint",
    store: { reslotLocalSystemContainer },
    tearleads,
  });
  return { drainedContainers, reslotLocalSystemContainer, settled };
}

test("a first launch's copy beside the account's current-slot folder moves to that slot, where it folds", async () => {
  const merge = supersede({
    activeNode: accountNode("account-v2", V2_SLOT),
    legacyNode: localNode("local-v1", V1_SLOT),
    move: "folds",
  });

  expect(await merge.settled).toBe(true);
  expect(merge.reslotLocalSystemContainer.mock.calls).toEqual([
    ["local-v1", V2_SLOT],
  ]);
  // Folded whole: nothing is moved or discarded document by document.
  expect(merge.drainedContainers).toEqual([]);
});

test("a copy that cannot fold is drained instead", async () => {
  const merge = supersede({
    activeNode: accountNode("account-v2", V2_SLOT),
    legacyNode: localNode("local-v1", V1_SLOT),
    move: "refused",
  });

  expect(await merge.settled).toBe(true);
  expect(merge.reslotLocalSystemContainer).toHaveBeenCalledTimes(1);
  expect(new Set(merge.drainedContainers)).toEqual(new Set(["local-v1"]));
});

test("a copy beside an account folder on the earlier slot is drained, never moved to that slot", async () => {
  const merge = supersede({
    activeNode: accountNode("account-v1", V1_SLOT),
    legacyNode: localNode("local-v2", V2_SLOT),
    move: "folds",
  });

  expect(await merge.settled).toBe(true);
  expect(merge.reslotLocalSystemContainer).not.toHaveBeenCalled();
  expect(new Set(merge.drainedContainers)).toEqual(new Set(["local-v2"]));
});

test("a copy under another parent than the folder is drained, not moved", async () => {
  // The move folds into a sibling only: here it would leave a second copy
  // on the current slot, with the contacts still in it.
  const merge = supersede({
    activeNode: accountNode("account-v2", V2_SLOT),
    legacyNode: { ...localNode("local-v1", V1_SLOT), parentId: "stale-root" },
    move: "moves",
  });

  expect(await merge.settled).toBe(true);
  expect(merge.reslotLocalSystemContainer).not.toHaveBeenCalled();
  expect(new Set(merge.drainedContainers)).toEqual(new Set(["local-v1"]));
});

test("a copy that moved without folding is not counted as merged", async () => {
  // The folder left the tree during the move. The copy now shares its slot
  // and the next listing folds it; it still holds its contacts.
  const merge = supersede({
    activeNode: accountNode("account-v2", V2_SLOT),
    legacyNode: localNode("local-v1", V1_SLOT),
    move: "moves",
  });

  expect(await merge.settled).toBe(false);
  expect(merge.drainedContainers).toEqual([]);
});
