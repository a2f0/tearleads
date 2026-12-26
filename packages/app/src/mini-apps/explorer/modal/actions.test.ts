import { expect, test } from "bun:test";
import type { ContainerNode, DocumentSummary } from "@tearleads/client-sdk";
import { syncedContainerDocumentObjectSyncState } from "@tearleads/client-sdk";
import { createExplorerContainerRulesContext } from "../model/containerRules";
import {
  type ExplorerModalSubmitParams,
  submitExplorerModalAction,
} from "./actions";

const containerNode: ContainerNode = {
  effectiveAccessLevel: "admin",
  id: "container-1",
  kind: "container",
  name: "Container",
  organizationId: "organization-1",
  parentId: "trash-container",
  syncState: syncedContainerDocumentObjectSyncState,
};

const trashNode: ContainerNode = {
  ...containerNode,
  id: "trash-container",
  name: "Trash",
  parentId: "root-container",
  systemSlot: "trash-slot",
};

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

function createSubmitParams(
  overrides: Partial<ExplorerModalSubmitParams>,
): ExplorerModalSubmitParams {
  return {
    clearModal: () => undefined,
    createChild: async () => null,
    draftName: "",
    draftTargetContainerId: "",
    expandNode: () => undefined,
    linkDocument: async () => null,
    logError: () => undefined,
    canShareWithPeer: true,
    modalState: null,
    moveContainer: async () => null,
    moveDocument: async () => null,
    nodes: [trashNode, containerNode],
    online: true,
    peerUserId: null,
    startContainerPurge: () => undefined,
    startEmptyTrash: () => undefined,
    renameContainer: async () => null,
    rulesContext: createExplorerContainerRulesContext({
      contactsContainerId: null,
      contactsSystemSlot: null,
      currentOrganizationId: "organization-1",
      selfContactIdentity: { status: "pending" },
      trashSystemSlot: "trash-slot",
    }),
    setBackgroundActionError: () => undefined,
    setModalError: () => undefined,
    setSelectedId: () => undefined,
    shareWithUser: async () => false,
    ...overrides,
  };
}

test("name modal actions trim container names before submission", async () => {
  const submittedCreates: string[] = [];
  const submittedRenames: string[] = [];

  await submitExplorerModalAction(
    createSubmitParams({
      createChild: async (_parentId, name) => {
        submittedCreates.push(name);
        return containerNode;
      },
      draftName: "  Child container  ",
      modalState: { mode: "create-child", nodeId: "container-1" },
    }),
  );

  await submitExplorerModalAction(
    createSubmitParams({
      draftName: "\tRenamed container\n",
      modalState: { mode: "rename", nodeId: "container-1" },
      renameContainer: async (_containerId, name) => {
        submittedRenames.push(name);
        return containerNode;
      },
    }),
  );

  expect(submittedCreates).toEqual(["Child container"]);
  expect(submittedRenames).toEqual(["Renamed container"]);
});

test("document move modal clears before the network mutation resolves", async () => {
  const moveDeferred = createDeferred<DocumentSummary | null>();
  const calls: string[] = [];

  await submitExplorerModalAction(
    createSubmitParams({
      clearModal: () => {
        calls.push("clear");
      },
      draftTargetContainerId: "target-container",
      modalState: { mode: "move-document", documentLocalId: "note-1" },
      moveDocument: () => moveDeferred.promise,
      setSelectedId: (id) => {
        calls.push(`select:${id}`);
      },
    }),
  );

  expect(calls).toEqual(["select:note-1", "clear"]);

  moveDeferred.resolve({
    accessStateHash: "access-state-hash",
    containerId: "target-container",
    documentId: "document-1",
    documentKind: "note",
    id: "note-1",
    title: "Moved note",
    updatedAt: "2026-06-20T00:00:00.000Z",
  });
  await moveDeferred.promise;
  await Promise.resolve();

  expect(calls).toEqual(["select:note-1", "clear"]);
});

async function expectOfflineRefusal(
  modalState: NonNullable<ExplorerModalSubmitParams["modalState"]>,
  expectedError: string,
) {
  const backgroundErrors: Array<string | null> = [];
  let starts = 0;

  await submitExplorerModalAction(
    createSubmitParams({
      modalState,
      online: false,
      setBackgroundActionError: (error) => {
        backgroundErrors.push(error);
      },
      startContainerPurge: () => {
        starts += 1;
      },
      startEmptyTrash: () => {
        starts += 1;
      },
    }),
  );

  expect(starts).toBe(0);
  expect(backgroundErrors).toEqual([expectedError]);
}

async function submitAndFlush(
  overrides: Partial<ExplorerModalSubmitParams>,
): Promise<{
  bannerErrors: Array<string | null>;
  logged: Array<[string | Error, unknown]>;
}> {
  const logged: Array<[string | Error, unknown]> = [];
  const bannerErrors: Array<string | null> = [];
  await submitExplorerModalAction(
    createSubmitParams({
      draftTargetContainerId: "target-container",
      logError: (message, cause) => {
        logged.push([message, cause]);
      },
      setBackgroundActionError: (error) => {
        bannerErrors.push(error);
      },
      ...overrides,
    }),
  );
  await Promise.resolve();
  await Promise.resolve();
  return { bannerErrors, logged };
}

test("purge modal navigates to the parent, hands off to the purge run, and closes", async () => {
  const calls: string[] = [];

  await submitExplorerModalAction(
    createSubmitParams({
      clearModal: () => calls.push("clear"),
      modalState: { mode: "purge", nodeId: "container-1" },
      setSelectedId: (id) => calls.push(`select:${id}`),
      startContainerPurge: (containerId) => calls.push(`purge:${containerId}`),
    }),
  );

  // The confirm modal re-selects the parent, kicks off the long-running purge
  // run (which owns the progress + cancel modal), then closes — it no longer
  // awaits the purge itself.
  expect(calls).toEqual([
    "select:trash-container",
    "purge:container-1",
    "clear",
  ]);
});

test("purge modal refuses to permanently delete while offline", async () => {
  // Offline permanent-delete short-circuits with a clear message and never
  // starts the purge run (there is no offline delete outbox).
  await expectOfflineRefusal(
    { mode: "purge", nodeId: "container-1" },
    "You must be online to permanently delete this folder.",
  );
});

test("empty-trash modal hands off to the empty-trash run and closes", async () => {
  const calls: string[] = [];

  await submitExplorerModalAction(
    createSubmitParams({
      clearModal: () => calls.push("clear"),
      modalState: { mode: "empty-trash", nodeId: "trash-container" },
      startEmptyTrash: (trashContainerId) =>
        calls.push(`empty:${trashContainerId}`),
    }),
  );

  expect(calls).toEqual(["empty:trash-container", "clear"]);
});

test("empty-trash modal refuses while offline", async () => {
  await expectOfflineRefusal(
    { mode: "empty-trash", nodeId: "trash-container" },
    "You must be online to empty the Trash.",
  );
});

test("a thrown document link reports the original error after the modal closed", async () => {
  const failure = new Error("link failed");
  const { bannerErrors, logged } = await submitAndFlush({
    linkDocument: async () => {
      throw failure;
    },
    modalState: { mode: "link-document", documentLocalId: "note-1" },
  });

  expect(bannerErrors).toEqual(["Failed to link document."]);
  expect(logged).toEqual([[expect.any(String), failure]]);
  expect(logged[0]?.[0]).not.toBe("Failed to link document.");
});

test("a document move lost to database teardown stays local", async () => {
  const { logged } = await submitAndFlush({
    modalState: { mode: "move-document", documentLocalId: "note-1" },
    moveDocument: async () => {
      // The SQLite worker client's own teardown message: the runtime was
      // released under the in-flight move.
      throw new Error("Database worker client has been destroyed.");
    },
  });

  expect(logged).toEqual([]);
});

test("a refused document move logs its label without an error", async () => {
  const { logged } = await submitAndFlush({
    modalState: { mode: "move-document", documentLocalId: "note-1" },
    moveDocument: async () => null,
  });

  expect(logged).toEqual([["Failed to move document.", undefined]]);
});

test("copy-document modal reports skipped attachments and clears on success", async () => {
  const backgroundErrors: Array<string | null> = [];
  let cleared = 0;

  await submitExplorerModalAction(
    createSubmitParams({
      clearModal: () => {
        cleared += 1;
      },
      copyDocument: async () => ({
        skippedAttachmentNames: ["diagram.png", "budget.pdf"],
        summary: {
          containerId: "target-container",
          documentId: null,
          documentKind: "note",
          id: "copied-doc",
          title: "Copied note",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      }),
      draftTargetContainerId: "target-container",
      modalState: { documentLocalId: "note-1", mode: "copy-document" },
      setBackgroundActionError: (error) => {
        backgroundErrors.push(error);
      },
    }),
  );

  expect(cleared).toBe(1);
  expect(backgroundErrors).toEqual([
    "Saved a copy, but 2 attachments could not be copied: diagram.png, budget.pdf.",
  ]);
});

test("discard-local-document modal passes its discardKind through to discardLocalDocument", async () => {
  const calls: Array<[string, string | undefined]> = [];

  await submitExplorerModalAction(
    createSubmitParams({
      discardLocalDocument: async (id, kind) => {
        calls.push([id, kind]);
        return true;
      },
      modalState: {
        discardKind: "local-edits",
        documentLocalId: "note-1",
        mode: "discard-local-document",
      },
    }),
  );

  expect(calls).toEqual([["note-1", "local-edits"]]);
});
