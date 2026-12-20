import { expect, test } from "bun:test";
import type { ContainerDocumentQueries } from "../../client";
import type { EngineClient } from "../../engine";
import { createEngineDocumentQueries } from "./engineDocumentQueries";

/** Queries an engine with an empty queue that holds one document, or none. */
function queriesOver(document: { readonly documentId: string | null } | null) {
  const client = {
    dispatch: async ({ method }: { readonly method: string }) =>
      method === "listPendingWrites"
        ? {
            kind: "pendingWrites",
            result: {
              localIntents: [],
              orphanedDocumentIds: [],
              pendingAttachments: [],
              queuedUpdates: [],
            },
          }
        : {
            document: document && {
              ...document,
              localId: "doc-import",
              title: "report",
              updatedAt: "2026-04-01T00:00:00Z",
            },
            kind: "documentSummary",
          },
  } as unknown as EngineClient;
  return createEngineDocumentQueries(client, {} as ContainerDocumentQueries);
}

test("a document that nothing has queued is synced only if the server has it", async () => {
  const held = queriesOver({ documentId: null });
  expect((await held.loadDocumentSyncState("doc-import"))?.status).toBe(
    "local-only",
  );
  const sent = queriesOver({ documentId: "document-1" });
  expect((await sent.loadDocumentSyncState("doc-import"))?.status).toBe(
    "synced",
  );
  const unknown = queriesOver(null);
  expect((await unknown.loadDocumentSyncState("doc-import"))?.status).toBe(
    "synced",
  );
});
