import { expect, test } from "bun:test";
import {
  createEngineClient,
  type EngineTransport,
  type EngineTransportPushHandlers,
} from "@tearleads/client-sdk";
import { waitFor } from "@testing-library/react";
import { getOrCreateEngineDocumentIndexes } from "./engineDocumentIndexes";

test("EngineDocumentIndexes advances revision on document/attachment invalidations while retained and ignores thumbnail or empty sync ticks", async () => {
  const pushRef: { current: EngineTransportPushHandlers | null } = {
    current: null,
  };
  const seenMethods: string[] = [];
  const transport: EngineTransport = {
    async execute(command) {
      seenMethods.push(command.method);
      if (command.method === "runIndexBackfillBatch") {
        return {
          kind: "indexBackfillBatch",
          result: {
            done: true,
            failedDocuments: 0,
            nextDocumentCursor: null,
            processedContainers: 0,
            processedDocuments: 1,
            prunedContainerOrphans: 0,
            prunedDocumentOrphans: 0,
            remainingContainers: 0,
            remainingDocuments: 0,
          },
        };
      }
      return { kind: "closed" };
    },
    subscribePushEvents(handlers) {
      pushRef.current = handlers;
      return () => {
        pushRef.current = null;
      };
    },
  };
  const client = createEngineClient(transport);
  const indexes = getOrCreateEngineDocumentIndexes(client, () => undefined);
  const release = indexes.retain();
  try {
    await waitFor(() => {
      expect(indexes.getSnapshot().search.state.status).toBe("ready");
    });
    const settledRevision = indexes.getSnapshot().search.revision;

    // Thumbnail-only and empty sync-status invalidations must not re-run Search.
    pushRef.current?.onInvalidateSlices?.(["explorer", "document-session"]);
    pushRef.current?.onInvalidateSlices?.([
      "runtime",
      "sync-queues",
      "system-monitor",
    ]);
    expect(indexes.getSnapshot().search.revision).toBe(settledRevision);
    expect(indexes.getSnapshot().calendar.revision).toBe(settledRevision);

    // Hydrated attachment / synced document invalidation advances revision live.
    pushRef.current?.onInvalidateSlices?.([
      "explorer",
      "favorites",
      "document-session",
      "document-history",
      "calendar",
      "contacts",
      "sync-queues",
    ]);
    expect(indexes.getSnapshot().search.revision).toBe(settledRevision + 1);
    expect(indexes.getSnapshot().calendar.revision).toBe(settledRevision + 1);

    // No slice snapshot RPCs were needed to observe invalidations.
    expect(seenMethods).toEqual(["runIndexBackfillBatch"]);

    // Releasing detaches the invalidation listener.
    release();
    pushRef.current?.onInvalidateSlices?.(["explorer", "sync-queues"]);
    expect(indexes.getSnapshot().search.revision).toBe(settledRevision + 1);
  } finally {
    release();
    await client.close();
  }
});
