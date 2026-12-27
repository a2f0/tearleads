import { expect, test } from "bun:test";
import type {
  EngineItemSyncState,
  EngineListItemWindowResult,
} from "@tearleads/core/engine-wasm";
import type { EngineClient } from "../../engine";
import {
  listEngineContainerDocumentSidebarWindow,
  listEngineContainerItemWindow,
} from "./engineContainerItemWindow";

const SENT: EngineItemSyncState = {
  blocked: false,
  category: null,
  hasPendingIntent: false,
  lastError: null,
  localOnly: false,
  pendingAttachmentBytes: 0,
  pendingAttachmentCount: 0,
  pendingUpdateCount: 0,
  refusalCode: null,
};
const FOLDER = {
  displayName: "Plans",
  icon: null,
  id: "plans",
  localCreatedAt: "1",
  localUpdatedAt: "2",
  organizationId: "",
  serverCreatedAt: "3",
  serverUpdatedAt: null,
};
const NOTE = {
  avatar: { byteLength: 3, mimeType: "image/png", storageKey: "a", width: 1 },
  containerId: "first",
  createdAt: null,
  documentId: "server-note",
  documentKind: "note",
  icon: "lucide:star",
  localId: "note",
  organizationId: "org",
  title: "Note",
  updatedAt: "4",
};

function engineWith(...items: ReadonlyArray<object>) {
  const asked: unknown[] = [];
  const dispatch = async (command: unknown) => {
    asked.push(command);
    const result = { items, totalCount: 2_500 } as EngineListItemWindowResult;
    return { kind: "itemWindow", result };
  };
  return { asked, client: { dispatch } as unknown as EngineClient };
}

const waiting = (state: Partial<EngineItemSyncState>) => ({
  document: NOTE,
  kind: "document",
  syncState: { ...SENT, ...state },
});

test("the engine sorts and counts what a folder shows", async () => {
  const { asked, client } = engineWith(
    { folder: FOLDER, kind: "folder", syncState: { ...SENT, localOnly: true } },
    waiting({}),
  );
  const window = await listEngineContainerItemWindow(client, {
    accessibleOrganizationIds: ["org"],
    containerId: "folder",
    currentOrganizationId: "",
    limit: 5_000_000_000,
    offset: Number.MAX_SAFE_INTEGER + 10_000,
    sort: { direction: "desc", key: "created" },
    visibleForeignSystemContainerNames: ["Contacts"],
    visibleSystemSlots: ["trash"],
  });
  expect(asked).toEqual([
    {
      input: {
        accessibleOrganizationIds: ["org"],
        containerId: "folder",
        currentOrganizationId: null,
        limit: 200,
        offset: Number.MAX_SAFE_INTEGER,
        sort: { direction: "desc", key: "created" },
        visibleForeignNames: ["Contacts"],
        visibleSystemSlots: ["trash"],
      },
      method: "listItemWindow",
    },
  ]);
  expect(window.totalCount).toBe(2_500);
  expect(window.rows).toMatchObject([
    {
      createdAt: "3",
      id: "plans",
      itemKind: "container",
      name: "Plans",
      syncState: { status: "local-only" },
      updatedAt: "2",
    },
    {
      avatar: { byteLength: 3, mimeType: "image/png", storageKey: "a" },
      containerId: "folder",
      createdAt: "4",
      documentId: "server-note",
      icon: "lucide:star",
      itemKind: "document",
      localId: "note",
      name: "Note",
      organizationId: "org",
      syncState: { status: "synced" },
      updatedAt: "4",
    },
  ]);
  expect(window.rows[0]).not.toHaveProperty("organizationId");
});

test("the sidebar lists the documents alone, the last changed first", async () => {
  const { asked, client } = engineWith(waiting({ pendingUpdateCount: 2 }));
  const window = await listEngineContainerDocumentSidebarWindow(client, {
    containerId: null,
    currentOrganizationId: "org",
    documentKind: "note",
    limit: 10,
    offset: 20,
  });
  expect(asked).toMatchObject([
    {
      input: {
        containerId: null,
        currentOrganizationId: "org",
        documentKind: "note",
        documentsOnly: true,
        offset: 20,
        sort: { direction: "desc", key: "modified" },
      },
    },
  ]);
  expect(window).toMatchObject({
    rows: [
      {
        containerId: "first",
        syncState: { pendingUpdateCount: 2, status: "pending" },
        title: "Note",
      },
    ],
    totalCount: 2_500,
  });
});

test("a row shows why its changes wait", async () => {
  const lastError = "The edit was refused.";
  const { client } = engineWith(
    waiting({
      blocked: true,
      category: "limit-exceeded",
      lastError,
      refusalCode: "request_too_large",
    }),
    waiting({ blocked: true, category: "sync-problem", lastError }),
    waiting({
      blocked: true,
      category: "waiting",
      refusalCode: "two_factor_required",
    }),
    waiting({
      blocked: true,
      category: "sync-problem",
      refusalCode: "unknown",
    }),
  );
  const { rows } = await listEngineContainerItemWindow(client, {
    containerId: "folder",
    limit: 10,
    offset: 0,
    sort: { direction: "asc", key: "name" },
  });
  expect(
    rows.map(({ syncState }) => [
      syncState.refusalCode,
      syncState.category,
      syncState.lastError,
    ]),
  ).toEqual([
    ["request_too_large", "limit-exceeded", lastError],
    ["server_rejected", "sync-problem", lastError],
    ["two_factor_required", "waiting", null],
    [null, null, null],
  ]);
});
