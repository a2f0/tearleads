import { afterEach, expect, test } from "bun:test";
import {
  type ContainerNode,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import type { RuntimeSnapshot } from "../../../providers/sdk/TearleadsProvider";
import type { ExplorerModelExplorer } from "../hooks/explorerModelTypes";
import { useExplorerContainerTrashActions } from "../hooks/useExplorerContainerTrashActions";
import { useExplorerDocumentModalState } from "../hooks/useExplorerDocumentModalState";
import { createExplorerContainerRulesContext } from "../model/containerRules";
import { ExplorerModalLayer } from "./view";

afterEach(() => cleanup());

const ORG = "org-1";
const TRASH_SLOT = "trash-slot";

function folder(
  id: string,
  parentId: string | null,
  overrides: Partial<ContainerNode> = {},
): ContainerNode {
  return {
    effectiveAccessLevel: "admin",
    id,
    kind: "container",
    name: id,
    organizationId: ORG,
    parentId,
    syncState: syncedContainerDocumentObjectSyncState,
    ...overrides,
  };
}

const root = folder("root", null);
const trash = folder("trash", "root", { systemSlot: TRASH_SLOT });
const inTrash = [root, trash, folder("old", "trash"), folder("inner", "old")];

interface ExplorerState {
  readonly nodes: ReadonlyArray<ContainerNode>;
  readonly organizationId?: string;
}

/**
 * The confirmation dialog, wired to the purge run as the panel does it. Lists
 * what reaches the calls that delete, and what the Explorer selects.
 */
function openConfirmation(
  action: "Delete Forever" | "Empty Trash",
  id: string,
) {
  const deleted: string[] = [];
  const selected: Array<string | null> = [];
  const deletes = async (deletedId: string) => {
    deleted.push(deletedId);
    return true;
  };

  function Confirmation({ nodes, organizationId = ORG }: ExplorerState) {
    const explorer = {
      emptyTrash: deletes,
      nodes,
      purgeContainer: deletes,
      trashSystemSlot: TRASH_SLOT,
    } as unknown as ExplorerModelExplorer;
    const { purgeRun, startContainerPurge } = useExplorerContainerTrashActions({
      appData: {
        auth: { organizationId },
        state: { online: true },
        util: { logError: () => undefined },
      } as unknown as RuntimeSnapshot,
      beginSelectionFollowUp: () => () => undefined,
      explorer,
      onSettled: () => undefined,
    });
    const modal = useExplorerDocumentModalState({
      canShareWithPeer: false,
      documentSummaries: [],
      explorer,
      linkDocument: async () => null,
      linkedContainerIdsByDocumentId: new Map(),
      logError: () => undefined,
      moveDocument: async () => null,
      online: true,
      peerUserId: null,
      rulesContext: createExplorerContainerRulesContext({
        contactsContainerId: null,
        contactsSystemSlot: null,
        currentOrganizationId: organizationId,
        selfContactIdentity: { status: "pending" },
        trashSystemSlot: TRASH_SLOT,
      }),
      selectionExpandNode: () => undefined,
      setSelectedId: (selectedId) => selected.push(selectedId),
      shareWithUser: async () => false,
      startContainerPurge,
      startEmptyTrash: purgeRun.startEmptyTrash,
    });
    const open =
      action === "Empty Trash"
        ? modal.openEmptyTrashModal
        : modal.openPurgeModal;
    return (
      <>
        <button type="button" onClick={() => open(id)}>
          Open
        </button>
        <p role="alert">{modal.backgroundActionError}</p>
        <ExplorerModalLayer {...modal} peerUserId={null} />
      </>
    );
  }

  const view = render(<Confirmation nodes={inTrash} />);
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  return {
    confirm: async () => {
      // Waits for the run, which reports its end to the panel.
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: action }));
      });
      expect(screen.queryByRole("dialog")).toBeNull();
      return {
        deleted,
        reported: screen.getByRole("alert").textContent,
        selected,
      };
    },
    /** What this device learns while the dialog is open. */
    receive: (state: ExplorerState) =>
      view.rerender(<Confirmation {...state} />),
  };
}

test("Delete Forever deletes a folder that is still in Trash", async () => {
  expect(await openConfirmation("Delete Forever", "inner").confirm()).toEqual({
    deleted: ["inner"],
    reported: "",
    selected: ["old"],
  });
});

test.each([
  ["meanwhile", "old"],
  ["with the one around it", "inner"],
])("Delete Forever keeps a folder that was restored %s", async (_how, id) => {
  const dialog = openConfirmation("Delete Forever", id);

  dialog.receive({
    nodes: [root, trash, folder("old", "root"), folder("inner", "old")],
  });

  expect(await dialog.confirm()).toEqual({
    deleted: [],
    reported: "This folder is no longer in Trash, so nothing was deleted.",
    selected: [],
  });
});

test("Delete Forever deletes a folder that was moved within Trash", async () => {
  const dialog = openConfirmation("Delete Forever", "inner");

  dialog.receive({
    nodes: [root, trash, folder("old", "trash"), folder("inner", "trash")],
  });

  expect(await dialog.confirm()).toEqual({
    deleted: ["inner"],
    reported: "",
    selected: ["trash"],
  });
});

test("Delete Forever says so when the user may no longer delete the folder", async () => {
  const dialog = openConfirmation("Delete Forever", "old");

  dialog.receive({
    nodes: [
      root,
      trash,
      folder("old", "trash", { effectiveAccessLevel: "write" }),
    ],
  });

  expect(await dialog.confirm()).toEqual({
    deleted: [],
    reported: "You no longer have permission to delete this folder.",
    selected: [],
  });
});

test("Empty Trash empties the Trash that it was opened for", async () => {
  expect(await openConfirmation("Empty Trash", "trash").confirm()).toEqual({
    deleted: ["trash"],
    reported: "",
    selected: [],
  });
});

test.each<[string, ExplorerState]>([
  ["is not the Trash", { nodes: [root, folder("trash", "root")] }],
  ["is another organization's", { nodes: inTrash, organizationId: "org-2" }],
  [
    "is not the user's to empty",
    { nodes: [root, { ...trash, effectiveAccessLevel: "write" }] },
  ],
])("Empty Trash empties nothing once the folder %s", async (_change, state) => {
  const dialog = openConfirmation("Empty Trash", "trash");

  dialog.receive(state);

  expect(await dialog.confirm()).toEqual({
    deleted: [],
    reported: "You can no longer empty this Trash, so nothing was deleted.",
    selected: [],
  });
});
