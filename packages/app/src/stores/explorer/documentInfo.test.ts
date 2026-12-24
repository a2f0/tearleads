import { expect, test } from "bun:test";
import type { EngineClientCommandResult } from "@tearleads/client-sdk";
import { createFakeEngineClient } from "../../../test/helpers/fakeEngineClient";
import {
  documentInfoRefreshKey,
  loadEngineLocalDocumentInfo,
  subscribeDocumentSyncCompletions,
} from "./documentInfo";

test("document info refreshes only for the selected document's latest relevant event", () => {
  const events = [
    {
      documentId: "document-1",
      id: "update-1",
      type: "document_update_created",
    },
    {
      documentId: "document-2",
      id: "update-2",
      type: "document_update_created",
    },
    {
      documentId: "document-1",
      id: "attachment-1",
      type: "blob_attachment_created",
    },
    {
      documentId: "document-1",
      id: "mutation-1",
      type: "document_mutation_created",
    },
  ];

  expect(documentInfoRefreshKey(events, "document-1")).toBe("mutation-1");
  expect(documentInfoRefreshKey(events, "document-2")).toBe("update-2");
  expect(documentInfoRefreshKey(events, "document-3")).toBe("");
  expect(documentInfoRefreshKey(events, null)).toBe("");
});

test("an unrelated event appended after a relevant event keeps its request generation", () => {
  const relevant = {
    documentId: "document-1",
    id: "update-1",
    type: "document_update_created",
  };

  expect(documentInfoRefreshKey([relevant], "document-1")).toBe("update-1");
  expect(
    documentInfoRefreshKey(
      [
        relevant,
        {
          documentId: "document-2",
          id: "update-2",
          type: "document_update_created",
        },
      ],
      "document-1",
    ),
  ).toBe("update-1");
});

test("a local document projection revision advances the request generation", () => {
  const events = [
    {
      documentId: "document-1",
      id: "update-1",
      type: "document_update_created",
    },
  ];

  expect(
    documentInfoRefreshKey(events, "document-1", "2026-07-14T12:00:00.000Z"),
  ).toBe("2026-07-14T12:00:00.000Z\u0000update-1");
  expect(
    documentInfoRefreshKey([], "document-1", "2026-07-14T12:00:01.000Z"),
  ).toBe("2026-07-14T12:00:01.000Z");
  expect(documentInfoRefreshKey([], "document-1", null, 3)).toBe(
    "\u0000sync:3",
  );
});

test("document sync completion emits only on a syncing-to-idle transition", () => {
  let listener: () => void = () => undefined;
  let syncing = false;
  let completions = 0;
  const unsubscribe = subscribeDocumentSyncCompletions(
    {
      getSnapshot: () => ({ syncing }),
      subscribe: (nextListener) => {
        listener = nextListener;
        return () => {
          listener = () => undefined;
        };
      },
    },
    () => {
      completions += 1;
    },
  );

  listener();
  syncing = true;
  listener();
  expect(completions).toBe(0);
  syncing = false;
  listener();
  listener();
  expect(completions).toBe(1);
  unsubscribe();
});

type QueuedUpdates = Extract<
  EngineClientCommandResult,
  { kind: "pendingWrites" }
>["result"]["queuedUpdates"];

type LoadedDocument = NonNullable<
  Extract<EngineClientCommandResult, { kind: "documentSummary" }>["document"]
>;

const NOTE = {
  containerId: "ctr-1",
  documentKind: "note",
  localId: "loc-1",
  organizationId: "org-1",
  title: "Note",
};

function makeClient(
  documentId: string | null,
  queuedUpdates: QueuedUpdates = [],
  dispatchedMethods: string[] = [],
  signedState: Pick<LoadedDocument, "accessStateHash" | "security"> = {
    accessStateHash: null,
  },
) {
  return createFakeEngineClient({
    async dispatch(command): Promise<EngineClientCommandResult> {
      dispatchedMethods.push(command.method);
      if (command.method === "loadDocumentSummary") {
        return {
          document: {
            ...NOTE,
            ...signedState,
            avatar: null,
            createdAt: "2026-12-21T00:00:00.000Z",
            documentId,
            effectiveAccessLevel: "admin",
            icon: null,
            updatedAt: "2026-12-21T00:00:00.000Z",
          },
          kind: "documentSummary",
        };
      }
      if (command.method === "listPendingWrites") {
        return {
          kind: "pendingWrites",
          result: {
            heldPlaces: [],
            localIntents: [],
            orphanedDocumentCount: 0,
            orphanedDocumentIds: [],
            pendingAttachments: [],
            queuedUpdates,
            retainedRecoveryFolderCount: 0,
            retainedRecoveryFolderIds: [],
            totalCount: 0,
          },
        };
      }
      if (command.method === "listBlobInfo") {
        return {
          kind: "blobInfoList",
          result: { rows: [], totalCount: 0 },
        };
      }
      if (command.method === "listDocumentFinalVoidUpdateIds") {
        return {
          kind: "documentFinalVoidUpdateIds",
          updateIds: ["upd-void-1", "upd-void-2"],
        };
      }
      throw new Error(`unexpected command: ${command.method}`);
    },
  }).client;
}

test("loadEngineLocalDocumentInfo reports voidUpdateCount for synced docs and skips lookup for local-only docs", async () => {
  const dispatchedMethods: string[] = [];
  const synced = await loadEngineLocalDocumentInfo(
    makeClient("srv-doc-1", [], dispatchedMethods),
    "loc-1",
  );
  expect(synced.local.voidUpdateCount).toBe(2);
  expect(dispatchedMethods).toContain("listDocumentFinalVoidUpdateIds");

  dispatchedMethods.length = 0;
  const localOnly = await loadEngineLocalDocumentInfo(
    makeClient(null, [], dispatchedMethods),
    "loc-1",
  );
  expect(localOnly.local.voidUpdateCount).toBe(0);
  expect(dispatchedMethods).not.toContain("listDocumentFinalVoidUpdateIds");
});

test("a document's info says when its text was last refused", async () => {
  const refusal = {
    syncFailureAttemptedAt: "2026-12-21T01:00:00.000Z",
    syncFailureCode: "write_access_denied",
    syncFailureMessage: "Write access was lost",
  };
  const queued: QueuedUpdates[number] = {
    ...NOTE,
    ...refusal,
    appKind: "documents",
    documentId: "srv-doc-1",
    lastTry: null,
    newestCreatedAt: "2026-12-21T00:00:00.000Z",
    oldestCreatedAt: "2026-12-21T00:00:00.000Z",
    updateCount: 1,
  };
  const client = makeClient("srv-doc-1", [queued]);
  const { local } = await loadEngineLocalDocumentInfo(client, "loc-1");
  expect(local).toMatchObject(refusal);

  const settled = await loadEngineLocalDocumentInfo(
    makeClient("srv-doc-1"),
    "loc-1",
  );
  expect(settled.local.syncFailureAttemptedAt).toBeNull();
});

test("a document's info holds the security values that the engine sent", async () => {
  const security = {
    accessEpoch: 3,
    lastCommitLsn: "0/7",
    peerPreemptionCount: 2,
  };
  const known = await loadEngineLocalDocumentInfo(
    makeClient("srv-doc-1", [], [], {
      accessStateHash: "state-hash",
      security,
    }),
    "loc-1",
  );
  expect(known.local).toMatchObject({
    ...security,
    accessStateHash: "state-hash",
  });

  // A synced document whose signed state has not been read yet: no value is made up.
  const unknown = await loadEngineLocalDocumentInfo(
    makeClient("srv-doc-1"),
    "loc-1",
  );
  expect(unknown.local).toMatchObject({
    accessEpoch: null,
    accessStateHash: null,
    lastCommitLsn: null,
    peerPreemptionCount: 0,
  });
});
