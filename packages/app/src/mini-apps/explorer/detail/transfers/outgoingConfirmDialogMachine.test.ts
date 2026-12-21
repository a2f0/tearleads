import { describe, expect, test } from "bun:test";
import type {
  PendingWriteQueueItem,
  PendingWriteQueueOperation,
} from "@tearleads/client-sdk";
import type { ExplorerRecoveryActions } from "../recovery/useExplorerRecoveryDocumentActions";
import {
  getOutgoingConfirmDialogMode,
  INITIAL_OUTGOING_CONFIRM_DIALOG_STATE,
  transitionOutgoingConfirmDialog,
} from "./outgoingConfirmDialogMachine";
import { dispatchOutgoingConfirmRequest } from "./useOutgoingConfirmations";

const NOW = "2026-06-01T00:00:00.000Z";

function makeOperation(
  overrides: Partial<PendingWriteQueueOperation>,
): PendingWriteQueueOperation {
  return {
    byteLength: 0,
    category: null,
    count: 1,
    createdAt: NOW,
    kind: "update",
    lastAttemptedAt: null,
    lastError: null,
    refusalCode: null,
    status: "pending",
    targetContainerId: null,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeItem(
  overrides: Partial<PendingWriteQueueItem>,
): PendingWriteQueueItem {
  return {
    category: null,
    containerId: "folder",
    createdAt: NOW,
    localId: "doc-local-1",
    name: "Private Note",
    namespace: null,
    objectKind: "document",
    operations: [makeOperation({})],
    organizationId: "org-1",
    primaryRefusalCode: null,
    remoteId: "doc-srv-1",
    status: "pending",
    updatedAt: NOW,
    ...overrides,
  };
}

function makeHeldItem(heldPath: string | null): PendingWriteQueueItem {
  return makeItem({
    category: heldPath ? "access-lost" : null,
    heldPlace: heldPath
      ? {
          containerIds: ["shared", "folder"],
          containerNames: ["Shared", "Folder"],
          heldPath,
        }
      : undefined,
    operations: [
      makeOperation({
        category: heldPath ? "access-lost" : null,
        refusalCode: heldPath ? "folder_place_changed" : null,
        status: heldPath ? "blocked" : "pending",
      }),
    ],
    primaryRefusalCode: heldPath ? "folder_place_changed" : null,
    status: heldPath ? "blocked" : "pending",
  });
}

function makeMoveItem(canCancel: boolean): PendingWriteQueueItem {
  return makeItem({
    category: canCancel ? "access-lost" : null,
    localId: "doc-local-2",
    name: "Moved Note",
    operations: [
      canCancel
        ? makeOperation({
            category: "access-lost",
            kind: "move",
            refusalCode: "write_access_denied",
            returnContainerId: "priv",
            status: "blocked",
            targetContainerId: "shared",
          })
        : makeOperation({}),
    ],
    primaryRefusalCode: canCancel ? "write_access_denied" : null,
    remoteId: "doc-srv-2",
    status: canCancel ? "blocked" : "pending",
  });
}

describe("outgoingConfirmDialogMachine", () => {
  test("reconcile updates live item while heldPath matches and closes when heldPath changes or clears", () => {
    const initialItem = makeHeldItem("folder/shared-a//");
    const opened = transitionOutgoingConfirmDialog(
      INITIAL_OUTGOING_CONFIRM_DIALOG_STATE,
      {
        heldPath: "folder/shared-a//",
        item: initialItem,
        type: "open-confirm-place",
      },
    );
    expect(opened.status).toBe("confirm-place");
    if (opened.status !== "confirm-place") return;
    expect(getOutgoingConfirmDialogMode(opened)).toBe("confirm-place");

    expect(
      transitionOutgoingConfirmDialog(opened, {
        type: "reconcile",
        writes: [initialItem],
      }),
    ).toBe(opened);

    const refreshed = {
      ...makeHeldItem("folder/shared-a//"),
      name: "Private Note Renamed",
    };
    const updated = transitionOutgoingConfirmDialog(opened, {
      type: "reconcile",
      writes: [refreshed],
    });
    expect(updated).toEqual({
      heldPath: "folder/shared-a//",
      item: refreshed,
      status: "confirm-place",
    });

    expect(
      transitionOutgoingConfirmDialog(opened, {
        type: "reconcile",
        writes: [makeHeldItem("folder/shared-b//")],
      }),
    ).toBe(INITIAL_OUTGOING_CONFIRM_DIALOG_STATE);

    expect(
      transitionOutgoingConfirmDialog(opened, {
        type: "reconcile",
        writes: [makeHeldItem(null)],
      }),
    ).toBe(INITIAL_OUTGOING_CONFIRM_DIALOG_STATE);
  });

  test("reconcile closes cancel-move when the move ends", () => {
    const moveItem = makeMoveItem(true);
    const opened = transitionOutgoingConfirmDialog(
      INITIAL_OUTGOING_CONFIRM_DIALOG_STATE,
      { item: moveItem, type: "open-cancel-move" },
    );
    expect(opened.status).toBe("cancel-move");
    expect(
      transitionOutgoingConfirmDialog(opened, {
        type: "reconcile",
        writes: [moveItem],
      }),
    ).toBe(opened);
    expect(
      transitionOutgoingConfirmDialog(opened, {
        type: "reconcile",
        writes: [makeMoveItem(false)],
      }),
    ).toBe(INITIAL_OUTGOING_CONFIRM_DIALOG_STATE);
  });

  test("dispatchOutgoingConfirmRequest invokes confirmHeldPlace with pinned heldPath", () => {
    const confirmed: Array<{
      heldPath: string;
      localId: string;
      objectKind: string;
    }> = [];
    const recoveryActions = {
      confirmHeldPlace: async (params: {
        heldPath: string;
        localId: string;
        objectKind: "container" | "document";
      }) => {
        confirmed.push(params);
        return true;
      },
    } as unknown as ExplorerRecoveryActions;

    const item = makeHeldItem("folder/shared-a//");
    const opened = transitionOutgoingConfirmDialog(
      INITIAL_OUTGOING_CONFIRM_DIALOG_STATE,
      {
        heldPath: "folder/shared-a//",
        item,
        type: "open-confirm-place",
      },
    );
    expect(opened.status).toBe("confirm-place");
    if (opened.status === "idle") return;

    dispatchOutgoingConfirmRequest(opened, {
      cancelMove: () => {},
      discardPendingWrites: () => {},
      recoveryActions,
    });
    expect(confirmed).toEqual([
      {
        heldPath: "folder/shared-a//",
        localId: "doc-local-1",
        objectKind: "document",
      },
    ]);
  });
});
