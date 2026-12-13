import { afterEach, expect, mock, test } from "bun:test";
import type {
  ContainerContentsStore,
  ContainerNode,
} from "@tearleads/client-sdk";
import { cleanup, renderHook } from "@testing-library/react";
import {
  localNode,
  systemNode,
  V1_SLOT,
  V2_SLOT,
} from "./contactsSlot.testUtils";
import { useUploadSelectedTrash } from "./useUploadSelectedTrash";

afterEach(cleanup);

const TRASH_SLOT =
  "sys_v1_ttttttttttttttttttttttttttttttttttttttttttt" as const;

function selectFolder(
  activeContainerNode: ContainerNode | undefined,
  isAuthenticated = true,
) {
  const ensureSystemContainer = mock(
    async (
      ..._args: Parameters<ContainerContentsStore["ensureSystemContainer"]>
    ) => null,
  );
  renderHook(() =>
    useUploadSelectedTrash({
      activeContainerNode,
      ensureSystemContainer,
      isAuthenticated,
      trashSystemSlot: TRASH_SLOT,
    }),
  );
  return ensureSystemContainer;
}

test("opening a Contacts copy the device holds on its own uploads nothing", () => {
  // On the earlier slot or the current one: only the system bootstrap, which
  // asks the account first, uploads Contacts.
  for (const slot of [V1_SLOT, V2_SLOT]) {
    expect(
      selectFolder(localNode("local-contacts", slot)),
    ).not.toHaveBeenCalled();
    cleanup();
  }
});

test("opening a Trash the signed-in device holds on its own queues its upload", () => {
  const trash = systemNode({
    id: "local-trash",
    name: "Trash",
    slot: TRASH_SLOT,
    status: "local-only",
  });

  expect(selectFolder(trash).mock.calls).toEqual([
    [
      TRASH_SLOT,
      "Trash",
      {
        deferRemoteBootstrap: true,
        icon: "theme:trash",
        skipAdvancedManagedRoot: true,
      },
    ],
  ]);
  cleanup();
  expect(selectFolder(trash, false)).not.toHaveBeenCalled();
  cleanup();
  expect(
    selectFolder({
      ...trash,
      syncState: { ...trash.syncState, status: "synced" },
    }),
  ).not.toHaveBeenCalled();
});
