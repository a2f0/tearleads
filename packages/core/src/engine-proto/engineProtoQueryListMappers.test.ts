import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import {
  ContactSummarySchema,
  ListPendingWritesResponseSchema,
  LoadDocumentSyncStateResponseSchema,
} from "../generated/tearleads/engine/v1/queries_pb";
import {
  DocumentSyncStatus,
  PendingWriteObjectKind,
  PendingWriteOperationKind,
  PendingWriteStatus,
} from "../generated/tearleads/engine/v1/queries_types_pb";
import {
  buildListPendingWritesRequest,
  mapContactSummary,
  mapDocumentSyncStateResponse,
  mapPendingWritesResponse,
} from "./engineProtoQueryListMappers";

test("pending writes map finished items, operations, move blockers, and leaversError", () => {
  const mapped = mapPendingWritesResponse(
    create(ListPendingWritesResponseSchema, {
      items: [
        {
          category: "waiting",
          containerId: "folder",
          createdAt: "2026-07-01T00:00:00.000Z",
          localId: "folder-1",
          objectKind: PendingWriteObjectKind.CONTAINER,
          operations: [
            {
              count: 1n,
              kind: PendingWriteOperationKind.MOVE,
              lastAttemptedAt: "tried-at",
              lastTryError: "HTTP 500",
              leaver: { isFolder: true, name: "Budget", others: 2n },
              refusalCode: "folder_move_refused",
              returnContainerId: "drafts",
              status: PendingWriteStatus.PENDING,
              targetContainerId: "archive",
            },
            {
              count: 1n,
              kind: PendingWriteOperationKind.CREATE,
              status: PendingWriteStatus.PENDING,
            },
          ],
          organizationId: "org-1",
          primaryRefusalCode: "folder_move_refused",
          remoteId: "folder-1",
          status: PendingWriteStatus.PENDING,
        },
        {
          heldPlace: {
            containerIds: ["shared", "plans"],
            containerNames: ["", "Plans"],
            heldPath: "plans/shared//",
          },
          localId: "note-1",
          name: "Note",
          objectKind: PendingWriteObjectKind.DOCUMENT,
          operations: [
            {
              byteLength: 12n,
              count: 1n,
              kind: PendingWriteOperationKind.ATTACHMENT,
              status: PendingWriteStatus.BLOCKED,
            },
          ],
          status: PendingWriteStatus.BLOCKED,
        },
      ],
      totalCount: 2n,
    }),
  );

  expect(mapped.leaversError).toBeNull();
  expect(mapped.totalCount).toBe(2);
  expect(mapped.items[0]).toMatchObject({
    category: "waiting",
    localId: "folder-1",
    objectKind: "container",
    organizationId: "org-1",
    primaryRefusalCode: "folder_move_refused",
    status: "pending",
  });
  expect(mapped.items[0]?.operations[0]).toMatchObject({
    kind: "move",
    lastAttemptedAt: "tried-at",
    lastTryError: "HTTP 500",
    leaver: { isFolder: true, name: "Budget", others: 2 },
    returnContainerId: "drafts",
    status: "pending",
  });
  expect(mapped.items[0]?.operations[1]?.leaver).toBeUndefined();
  expect(mapped.items[0]?.operations[1]?.returnContainerId).toBeUndefined();
  expect(mapped.items[1]).toMatchObject({
    heldPlace: {
      containerIds: ["shared", "plans"],
      containerNames: ["", "Plans"],
      heldPath: "plans/shared//",
    },
    name: "Note",
    objectKind: "document",
    status: "blocked",
  });

  const failed = mapPendingWritesResponse(
    create(ListPendingWritesResponseSchema, {
      leaversError: "sqlite: missing table",
    }),
  );
  expect(failed.leaversError).toBe("sqlite: missing table");
});

test("only who asks for it learns what has to leave a folder", () => {
  expect(buildListPendingWritesRequest()).toEqual({ withLeavers: false });
  expect(
    buildListPendingWritesRequest({ limit: 5, withLeavers: true }),
  ).toEqual({ limit: 5, withLeavers: true });
});

test("document sync state maps held place, refused move, and attempted timestamp", () => {
  const mapped = mapDocumentSyncStateResponse(
    create(LoadDocumentSyncStateResponseSchema, {
      category: "access-lost",
      heldPlace: {
        containerIds: ["folder"],
        containerNames: ["Plans"],
        heldPath: "folder/",
      },
      lastError: "move denied",
      pendingAttachmentBytes: 42n,
      pendingAttachmentCount: 2,
      pendingUpdateCount: 3n,
      refusalCode: "move_access_denied",
      refusedMove: { returnContainerId: "drafts" },
      status: DocumentSyncStatus.BLOCKED,
      syncFailureAttemptedAt: "2026-12-21T01:00:00.000Z",
    }),
  );
  expect(mapped).toEqual({
    category: "access-lost",
    heldPlace: {
      containerIds: ["folder"],
      containerNames: ["Plans"],
      heldPath: "folder/",
    },
    lastError: "move denied",
    pendingAttachmentBytes: 42,
    pendingAttachmentCount: 2,
    pendingUpdateCount: 3,
    refusalCode: "move_access_denied",
    refusedMove: { returnContainerId: "drafts" },
    status: "blocked",
    syncFailureAttemptedAt: "2026-12-21T01:00:00.000Z",
  });
});

test("contact summaries carry their projected avatar when present", () => {
  const withAvatar = mapContactSummary(
    create(ContactSummarySchema, {
      avatar: {
        blobId: "blob-1",
        byteLength: 4096n,
        mimeType: "image/webp",
        storageKey: "key-1",
      },
      firstName: "Ada",
      localId: "contact-1",
    }),
  );
  expect(withAvatar.avatar).toEqual({
    blobId: "blob-1",
    byteLength: 4096,
    mimeType: "image/webp",
    storageKey: "key-1",
  });

  const withoutAvatar = mapContactSummary(
    create(ContactSummarySchema, {
      firstName: "Grace",
      localId: "contact-2",
    }),
  );
  expect(withoutAvatar.avatar).toBeNull();
});
