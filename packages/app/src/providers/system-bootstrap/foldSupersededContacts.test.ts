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
 * A superseded local copy beside the account's folder. `folds` says whether
 * the store can fold the copy into the folder; the copy holds no documents,
 * so a drain of it finds nothing left and reports it drained.
 */
function supersede(input: {
  readonly activeNode: ContainerNode;
  readonly folds: boolean;
  readonly legacyNode: ContainerNode;
}) {
  const reslotLocalSystemContainer = mock(
    async (
      ..._args: Parameters<ContainerContentsStore["reslotLocalSystemContainer"]>
    ) => (input.folds ? input.activeNode : null),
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
    folds: true,
    legacyNode: localNode("local-v1", V1_SLOT),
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
    folds: false,
    legacyNode: localNode("local-v1", V1_SLOT),
  });

  expect(await merge.settled).toBe(true);
  expect(merge.reslotLocalSystemContainer).toHaveBeenCalledTimes(1);
  expect(new Set(merge.drainedContainers)).toEqual(new Set(["local-v1"]));
});

test("a copy beside an account folder on the earlier slot is drained, never moved to that slot", async () => {
  const merge = supersede({
    activeNode: accountNode("account-v1", V1_SLOT),
    folds: true,
    legacyNode: localNode("local-v2", V2_SLOT),
  });

  expect(await merge.settled).toBe(true);
  expect(merge.reslotLocalSystemContainer).not.toHaveBeenCalled();
  expect(new Set(merge.drainedContainers)).toEqual(new Set(["local-v2"]));
});
