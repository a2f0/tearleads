import { describe, expect, test } from "bun:test";
import {
  createEngineClient,
  type EngineClient,
  type EngineSliceId,
  type EngineTransport,
  type EngineTransportPushHandlers,
} from "../engine";
import { subscribeEngineSliceInvalidations } from "./engineSliceUpdates";

describe("subscribeEngineSliceInvalidations", () => {
  test("notifies only when every required slice is invalidated and skips slice snapshot reads", async () => {
    const pushRef: { current: EngineTransportPushHandlers | null } = {
      current: null,
    };
    const executedMethods: string[] = [];
    const transport: EngineTransport = {
      async execute(command) {
        executedMethods.push(command.method);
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
    try {
      const seenBatches: Array<ReadonlyArray<EngineSliceId>> = [];
      let changes = 0;
      const unsubRaw = client.onSlicesInvalidated?.((slices) => {
        seenBatches.push(slices);
      });
      const unsubChanges = subscribeEngineSliceInvalidations(
        client,
        ["sync-queues", "document-history"],
        () => {
          changes += 1;
        },
      );

      // Partial match missing sync-queues must not fire.
      pushRef.current?.onInvalidateSlices?.([
        "document-history",
        "document-session",
      ]);
      expect(changes).toBe(0);

      // Partial match missing document-history (e.g. empty sync tick) must not fire.
      pushRef.current?.onInvalidateSlices?.([
        "runtime",
        "sync-queues",
        "system-monitor",
      ]);
      expect(changes).toBe(0);

      // Live attachment hydration / document sync invalidates both required slices.
      pushRef.current?.onInvalidateSlices?.([
        "document-session",
        "document-history",
        "calendar",
        "contacts",
        "sync-queues",
      ]);
      expect(changes).toBe(1);

      // Unknown / non-canonical tokens are ignored without notifying subscribers.
      pushRef.current?.onInvalidateSlices?.(["documents"]);
      expect(changes).toBe(1);

      // Engine restart invalidates every slice, prompting a refresh.
      pushRef.current?.onEngineRestart?.();
      expect(changes).toBe(2);

      // Observing invalidations makes zero getSliceSnapshot RPCs.
      expect(executedMethods).toEqual([]);
      expect(seenBatches).toHaveLength(4);

      unsubChanges();
      unsubRaw?.();
      pushRef.current?.onInvalidateSlices?.([
        "document-history",
        "sync-queues",
      ]);
      expect(changes).toBe(2);
    } finally {
      await client.close();
    }
  });

  test("falls back to slice updates on the first required slice when onSlicesInvalidated is unavailable", () => {
    const listenerRef: { current: (() => void) | null } = { current: null };
    let status: "loading" | "ready" = "loading";
    let revision = 0;
    const minimalClient = {
      getSnapshot() {
        return status === "ready"
          ? { error: null, revision, slice: "sync-queues", state: {}, status }
          : {
              error: null,
              revision: null,
              slice: "sync-queues",
              state: null,
              status,
            };
      },
      subscribe(_slice: string, cb: () => void) {
        listenerRef.current = cb;
        return () => {
          listenerRef.current = null;
        };
      },
    } as unknown as EngineClient;

    let changes = 0;
    const unsub = subscribeEngineSliceInvalidations(
      minimalClient,
      ["sync-queues", "document-history"],
      () => {
        changes += 1;
      },
    );

    // Initial cold hydration is skipped.
    status = "ready";
    revision = 1;
    listenerRef.current?.();
    expect(changes).toBe(0);

    // Subsequent update notifies.
    revision = 2;
    listenerRef.current?.();
    expect(changes).toBe(1);

    unsub();
    revision = 3;
    listenerRef.current?.();
    expect(changes).toBe(1);
  });
});
