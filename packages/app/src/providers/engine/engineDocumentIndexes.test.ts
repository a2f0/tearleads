import { expect, test } from "bun:test";
import {
  createEngineClient,
  type EngineTransport,
  type EngineTransportPushHandlers,
} from "@tearleads/client-sdk";
import { waitFor } from "@testing-library/react";
import { getOrCreateEngineDocumentIndexes } from "./engineDocumentIndexes";

function createTestIndexClient() {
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
  return { client: createEngineClient(transport), pushRef, seenMethods };
}

test("EngineDocumentIndexes coalesces document/attachment invalidation bursts and ignores thumbnail or empty sync ticks", async () => {
  const { client, pushRef, seenMethods } = createTestIndexClient();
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
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(indexes.getSnapshot().search.revision).toBe(settledRevision);
    expect(indexes.getSnapshot().calendar.revision).toBe(settledRevision);

    // A burst of document/attachment invalidations coalesces into one advance.
    for (let index = 0; index < 5; index += 1) {
      pushRef.current?.onInvalidateSlices?.([
        "explorer",
        "favorites",
        "document-session",
        "document-history",
        "calendar",
        "contacts",
        "sync-queues",
      ]);
    }
    expect(indexes.getSnapshot().search.revision).toBe(settledRevision);
    await waitFor(() => {
      expect(indexes.getSnapshot().search.revision).toBe(settledRevision + 1);
    });
    // Non-calendar document/attachment invalidations leave calendar's revision untouched.
    expect(indexes.getSnapshot().calendar.revision).toBe(settledRevision);
    // Confirm no second trailing publish fires after the coalesced tick.
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(indexes.getSnapshot().search.revision).toBe(settledRevision + 1);

    // No slice snapshot RPCs were needed to observe invalidations.
    expect(seenMethods).toEqual(["runIndexBackfillBatch"]);
  } finally {
    release();
    await client.close();
  }
});

test("EngineDocumentIndexes cancels a pending coalesced refresh timer on release", async () => {
  const { client, pushRef } = createTestIndexClient();
  const indexes = getOrCreateEngineDocumentIndexes(client, () => undefined);
  const release = indexes.retain();
  try {
    await waitFor(() => {
      expect(indexes.getSnapshot().search.state.status).toBe("ready");
    });
    const settledRevision = indexes.getSnapshot().search.revision;
    let notificationsAfterRelease = 0;
    const unsubscribe = indexes.subscribe(() => {
      notificationsAfterRelease += 1;
    });

    pushRef.current?.onInvalidateSlices?.(["explorer", "sync-queues"]);
    release();
    notificationsAfterRelease = 0;

    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(notificationsAfterRelease).toBe(0);
    expect(indexes.getSnapshot().search.revision).toBe(settledRevision);
    unsubscribe();
  } finally {
    release();
    await client.close();
  }
});
