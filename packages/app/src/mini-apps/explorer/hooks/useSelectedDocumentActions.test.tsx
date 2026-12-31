import { afterEach, expect, spyOn, test } from "bun:test";
import type {
  BlobStore,
  ContainerDocumentLinks,
  ContainerNode,
  DocumentSummary,
  EngineClient,
  EngineClientCommandResult,
} from "@tearleads/client-sdk";
import { deriveOrganizationTrashSystemSlot } from "@tearleads/crypto";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createFakeEngineClient } from "../../../../test/helpers/engine/fakeEngineClient";
import {
  createDestroyedWorkerLoader,
  createExplorerContainerNode,
  createExplorerDocumentSummary,
  createExplorerRulesContextFixture,
  expectDestroyedWorkerTeardownStaysLocal,
  renderSelectedDocumentActionsHarness,
} from "../../../../test/helpers/explorer-hooks/documentActionTestFixtures";
import * as UseIdentityEngineClient from "../../../providers/engine/useIdentityEngineClient";
import * as FileSaverProvider from "../../../providers/file-saver/FileSaverProvider";
import { useExplorerLocalDocumentInfoLoader } from "../../../stores/explorer/documentInfoLocal";
import { getSelectedDocumentMutationState } from "./selectedDocumentMutationState";
import { useExplorerDocumentDownload } from "./useExplorerDocumentDownload";
import { useSelectedDocumentActions } from "./useSelectedDocumentActions";

const activeSpies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  while (activeSpies.length > 0) {
    activeSpies.pop()?.mockRestore();
  }
});

const CONTACTS_SLOT = "contacts-slot";
const TRASH_SLOT = deriveOrganizationTrashSystemSlot("org-1");
const CONTACTS_CONTAINER_ID = "contacts-container";
const TRASH_CONTAINER_ID = "trash-container";

const { rulesContext } = await createExplorerRulesContextFixture({
  contactsContainerId: CONTACTS_CONTAINER_ID,
  contactsSystemSlot: CONTACTS_SLOT,
  currentOrganizationId: null,
  trashSystemSlot: TRASH_SLOT,
});

const nodes: ReadonlyArray<ContainerNode> = [
  createExplorerContainerNode("root-container", { name: "/", parentId: null }),
  createExplorerContainerNode(CONTACTS_CONTAINER_ID, {
    systemSlot: CONTACTS_SLOT,
  }),
  createExplorerContainerNode(TRASH_CONTAINER_ID, { systemSlot: TRASH_SLOT }),
  createExplorerContainerNode("user-container", { name: "Documents" }),
  createExplorerContainerNode("read-only-folder", {
    effectiveAccessLevel: "read",
  }),
];

function renderActions(
  params: Omit<
    Parameters<typeof renderSelectedDocumentActionsHarness>[0],
    "nodes" | "rulesContext"
  >,
) {
  return renderSelectedDocumentActionsHarness({
    ...params,
    nodes,
    rulesContext,
  });
}

function orphanNote(overrides: Partial<DocumentSummary>): DocumentSummary {
  return createExplorerDocumentSummary({
    containerId: null,
    documentKind: "note",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...overrides,
  });
}

test("move action allows custom contacts from contacts to trash only", async () => {
  const contactDocument = createExplorerDocumentSummary({
    containerId: CONTACTS_CONTAINER_ID,
    documentId: "contact-document",
    documentKind: "contact",
    id: "local-contact-2",
    title: "Ada Lovelace",
    updatedAt: "2026-06-01T00:00:00.000Z",
  });
  const { moves, view } = renderActions({
    documentSummaries: [contactDocument],
  });

  await expect(
    view.result.current.moveDocument(contactDocument.id, "user-container"),
  ).resolves.toBeNull();
  await expect(
    view.result.current.moveDocument(contactDocument.id, TRASH_CONTAINER_ID, {
      replaceLinkedContainers: true,
      sourceContainerId: CONTACTS_CONTAINER_ID,
    }),
  ).resolves.toEqual(
    expect.objectContaining({ containerId: TRASH_CONTAINER_ID }),
  );

  expect(moves).toEqual([
    expect.objectContaining({
      replaceLinkedContainers: true,
      sourceContainerId: CONTACTS_CONTAINER_ID,
      targetContainerId: TRASH_CONTAINER_ID,
    }),
  ]);
});

test("a move from a secondary link rechecks that placement before moving the document", async () => {
  const document = createExplorerDocumentSummary({
    containerId: "read-only-folder",
    documentId: "linked-note",
    documentKind: "note",
    id: "local-note",
    title: "Linked note",
    updatedAt: "2026-11-19T00:00:00Z",
  });
  let linked = true;
  const { moves, view } = renderActions({
    documentSummaries: [document],
    loadDocumentSummary: async (id, source) =>
      linked && id === document.id && source === "user-container"
        ? { ...document, containerId: source }
        : null,
  });
  const options = {
    replaceLinkedContainers: true,
    sourceContainerId: "user-container",
  };
  await view.result.current.moveDocument(
    document.id,
    TRASH_CONTAINER_ID,
    options,
  );
  expect(moves).toHaveLength(1);
  linked = false;
  expect(
    await view.result.current.moveDocument(
      document.id,
      TRASH_CONTAINER_ID,
      options,
    ),
  ).toBeNull();
  expect(moves).toHaveLength(1);
});

test("move action allows documents without a source container", async () => {
  const document = orphanNote({
    documentId: "orphan-document",
    id: "orphan-local-document",
    title: "Detached document",
  });
  const { moves, view } = renderActions({ documentSummaries: [document] });

  await expect(
    view.result.current.moveDocument(document.id, "user-container"),
  ).resolves.toEqual(
    expect.objectContaining({ containerId: "user-container" }),
  );

  expect(moves).toEqual([
    expect.objectContaining({ targetContainerId: "user-container" }),
  ]);
});

test("move action rejects a null-container document with surviving links", async () => {
  const document = orphanNote({
    documentId: "linked-document",
    id: "linked-local-document",
    title: "Linked document",
  });
  const { moves, view } = renderActions({
    documentSummaries: [document],
    linkedContainerIdsByDocumentId: new Map([
      ["linked-document", ["surviving-container"]],
    ]),
  });

  await expect(
    view.result.current.moveDocument(document.id, "user-container"),
  ).resolves.toBeNull();
  expect(moves).toEqual([]);
});

test("move action rejects an orphan outside the active organization scope", async () => {
  const document = orphanNote({
    documentId: "foreign-document",
    id: "foreign-local-document",
    title: "Foreign document",
  });
  const { moves, view } = renderActions({
    documentSummaries: [document],
    loadOrphanedDocumentSummary: async () => null,
  });

  await expect(
    view.result.current.moveDocument(document.id, "user-container"),
  ).resolves.toBeNull();
  expect(moves).toEqual([]);
});

// The context-menu download has no UI surface of its own, so a failed info
// load was invisible; it must reach the logger with the original Error.
test("a failed document download reports the original error", async () => {
  const failure = new Error("document info unavailable");
  const logged: Array<[string | Error, unknown]> = [];
  const { result } = renderHook(() =>
    useExplorerDocumentDownload({
      blobStore: {} as BlobStore,
      loadDocumentInfo: async () => {
        throw failure;
      },
      logError: (message, cause) => {
        logged.push([message, cause]);
      },
    }),
  );

  act(() => {
    result.current("local-document-1");
  });

  await waitFor(() => {
    expect(logged).toEqual([
      ["Failed to download the explorer document", failure],
    ]);
  });
});

test("a document download lost to database teardown stays local", async () => {
  const worker = createDestroyedWorkerLoader();
  const { result } = renderHook(() =>
    useExplorerDocumentDownload({
      blobStore: {} as BlobStore,
      loadDocumentInfo: worker.load,
      logError: worker.logError,
    }),
  );

  await expectDestroyedWorkerTeardownStaysLocal({
    getLoadCount: worker.getLoadCount,
    logged: worker.logged,
    trigger: () => result.current("local-document-1"),
  });
});

function makeLocalFileAttachmentEngineClient(
  dispatched: string[],
): EngineClient {
  return createFakeEngineClient({
    async dispatch(command): Promise<EngineClientCommandResult> {
      dispatched.push(command.method);
      if (command.method === "loadDocumentSummary") {
        return {
          document: {
            accessStateHash: null,
            avatar: null,
            containerId: "ctr-1",
            createdAt: "2026-12-21T00:00:00.000Z",
            documentId: "srv-doc-1",
            documentKind: "file",
            effectiveAccessLevel: "admin",
            icon: null,
            localId: "local-doc-1",
            organizationId: "org-1",
            title: "Report.pdf",
            updatedAt: "2026-12-21T00:00:00.000Z",
          },
          kind: "documentSummary",
        };
      }
      if (command.method === "loadDocumentSyncState") {
        return {
          kind: "documentSyncState",
          state: {
            category: null,
            lastError: null,
            pendingAttachmentBytes: 0,
            pendingAttachmentCount: 0,
            pendingUpdateCount: 0,
            refusalCode: null,
            status: "synced",
            syncFailureAttemptedAt: null,
          },
        };
      }
      if (command.method === "listBlobInfo") {
        return {
          kind: "blobInfoList",
          result: {
            rows: [
              {
                blobId: "blob-1",
                byteLength: 4,
                createdAt: "2026-12-21T00:00:00.000Z",
                documentCount: 1,
                key: "blob-key-1",
                mimeType: "application/pdf",
                name: "Report.pdf",
                organizationId: "org-1",
                referenceCount: 1,
                references: [
                  {
                    attachmentKind: "local",
                    blobId: "blob-1",
                    byteLength: 4,
                    containerId: "ctr-1",
                    createdAt: "2026-12-21T00:00:00.000Z",
                    documentIcon: null,
                    documentId: "srv-doc-1",
                    documentKind: "file",
                    documentTitle: "Report.pdf",
                    localId: "local-doc-1",
                    mimeType: "application/pdf",
                    name: "Report.pdf",
                    slotId: "file",
                    storageKey: "blob-key-1",
                    updatedAt: "2026-12-21T00:00:00.000Z",
                  },
                ],
                storageKey: "blob-key-1",
                updatedAt: "2026-12-21T00:00:00.000Z",
              },
            ],
            totalCount: 1,
          },
        };
      }
      if (command.method === "listDocumentFinalVoidUpdateIds") {
        return { kind: "documentFinalVoidUpdateIds", updateIds: [] };
      }
      throw new Error(
        `[org_sync_paused] unexpected remote call: ${command.method}`,
      );
    },
  }).client;
}

test("a local document download saves cached bytes without calling remote access", async () => {
  const dispatched: string[] = [];
  const saved: Array<{
    readonly fileName: string;
    readonly bytes: Uint8Array;
  }> = [];
  const logged: Array<[string | Error, unknown]> = [];
  const engineClient = makeLocalFileAttachmentEngineClient(dispatched);

  activeSpies.push(
    spyOn(UseIdentityEngineClient, "useIdentityEngineClient").mockReturnValue(
      engineClient,
    ),
    spyOn(FileSaverProvider, "useFileSaver").mockReturnValue({
      saveFile: async (input) => {
        saved.push({ bytes: input.data, fileName: input.fileName });
      },
    }),
  );

  const blobStore = {
    readBytes: async (key: string) =>
      key === "blob-key-1" ? new Uint8Array([1, 2, 3, 4]) : null,
  } as unknown as BlobStore;

  const { result } = renderHook(() => {
    const loadDocumentInfo = useExplorerLocalDocumentInfoLoader();
    return useExplorerDocumentDownload({
      blobStore,
      loadDocumentInfo,
      logError: (message, cause) => {
        logged.push([message, cause]);
      },
    });
  });

  act(() => {
    result.current("local-doc-1");
  });

  await waitFor(() => {
    expect(saved).toHaveLength(1);
  });
  expect(saved[0]?.fileName).toBe("Report.pdf");
  expect(Array.from(saved[0]?.bytes ?? [])).toEqual([1, 2, 3, 4]);
  expect(logged).toEqual([]);
  expect(dispatched).not.toContain("remoteContainerMutation");
});

test("Explorer offers and creates a link while offline, then invalidates the destination", async () => {
  const note = createExplorerDocumentSummary({
    containerId: "source",
    documentId: "remote",
    id: "local",
    title: "Note",
    updatedAt: "2026-09-18T00:00:00.000Z",
  });
  const offlineNodes: ContainerNode[] = ["source", "destination"].map((id) =>
    createExplorerContainerNode(id, {
      organizationId: "org",
      parentId: null,
    }),
  );
  const { rulesContext: offlineRulesContext } =
    await createExplorerRulesContextFixture({
      contactsContainerId: null,
      contactsSystemSlot: null,
      currentOrganizationId: "org",
      trashSystemSlot: null,
    });
  const linkedTargets: string[] = [];
  const refreshedTargets: string[] = [];
  const appData = {
    auth: { isAuthenticated: false },
    canMutateDocumentLinks: false,
    canMutateUnsyncedDocumentLinks: true,
    infra: { dbStatus: "ready" },
    linkDocumentToContainer: async (input) => {
      linkedTargets.push(input.targetContainerId);
      return input.note;
    },
    state: { online: false },
  } satisfies Parameters<
    typeof getSelectedDocumentMutationState
  >[0]["appData"] &
    Pick<
      ContainerDocumentLinks,
      | "canMutateDocumentLinks"
      | "canMutateUnsyncedDocumentLinks"
      | "linkDocumentToContainer"
    >;
  const gates = getSelectedDocumentMutationState({
    appData,
    canResolveTrashContainer: false,
    nodes: offlineNodes,
    rulesContext: offlineRulesContext,
    selectedDocument: note,
    selectedDocumentLinkTargetOptions: [
      { icon: null, id: "destination", label: "destination" },
    ],
    selectedDocumentLinkedContainerIds: ["source"],
    selectedDocumentMoveTargetOptions: [],
    trashContainerId: null,
    trashSystemSlot: null,
  });
  expect(gates.canLinkSelectedDocument).toBe(true);
  expect(gates.canUnlinkSelectedDocument).toBe(false);
  const { result } = renderHook(() =>
    useSelectedDocumentActions({
      appData: appData as unknown as ContainerDocumentLinks,
      documentSummaries: [note],
      expandNode: () => {},
      linkedContainerIdsByDocumentId: new Map([["remote", ["source"]]]),
      loadDocumentSummary: async () => note,
      loadOrphanedDocumentSummary: async () => null,
      mergeDocumentSummary: () => {},
      nodes: offlineNodes,
      onDocumentLinksChanged: (ids) => refreshedTargets.push(...ids),
      rulesContext: offlineRulesContext,
      setLinkedContainerIdsForDocument: () => {},
    }),
  );
  await act(async () => {
    expect(await result.current.linkDocument("local", "destination")).toEqual(
      note,
    );
  });
  expect(linkedTargets).toEqual(["destination"]);
  expect(refreshedTargets).toEqual(["destination"]);
});
