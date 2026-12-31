import { describe, expect, test } from "bun:test";
import { openNativeMemoryEngine } from "@tearleads/core/native";
import type { CoLocatedSyncWebSocketLike } from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import { isCoLocatedRustEngineRequest } from "../sqlite/engine-worker/protocol/coLocatedRustEngineProtocol";
import {
  createDirectEngineTransport,
  createEngineClient,
  type EngineClientCommand,
  type EngineClientCommandResult,
  type EngineTransport,
  type EngineWasmSyncStatus,
} from ".";

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

class StubWebSocket implements CoLocatedSyncWebSocketLike {
  readyState = 1;
  closed = false;
  private readonly closeListeners = new Set<
    (event: { readonly code?: number; readonly wasClean?: boolean }) => void
  >();
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(
    type: "message",
    listener: (event: { readonly data: unknown }) => void,
  ): void;
  addEventListener(
    type: "close",
    listener: (event: {
      readonly code?: number;
      readonly wasClean?: boolean;
    }) => void,
  ): void;
  addEventListener(type: "error", listener: () => void): void;
  addEventListener(type: string, listener: unknown): void {
    if (type === "close" && typeof listener === "function") {
      this.closeListeners.add(
        listener as (event: {
          readonly code?: number;
          readonly wasClean?: boolean;
        }) => void,
      );
    }
  }
  send(): void {}
  emitClose(code = 1006, wasClean?: boolean): void {
    for (const fn of this.closeListeners) {
      fn({ code, ...(wasClean !== undefined ? { wasClean } : {}) });
    }
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
  }
}

describe("EngineClient cache eviction, error recovery, and direct sync runner", () => {
  test("never evicts a newly created slice entry when >256 idle entries exist", async () => {
    const engine = openNativeMemoryEngine();
    const client = createEngineClient(
      createDirectEngineTransport(engine, { closeHostOnClose: true }),
    );
    try {
      await client.dispatch({ method: "migrateSchema" });
      for (let i = 0; i < 260; i += 1) {
        await client.refreshSlice("explorer", { containerId: `idle-ctr-${i}` });
      }

      let runtimeNotifies = 0;
      const unsub = client.subscribe("runtime", () => {
        runtimeNotifies += 1;
      });
      await waitUntil(() => client.getSnapshot("runtime").status === "ready");
      expect(runtimeNotifies).toBe(1);

      await client.dispatch({
        method: "setOrgSyncPause",
        organizationId: "org-evict",
        paused: true,
      });
      await waitUntil(() => {
        const snap = client.getSnapshot("runtime");
        return (
          snap.status === "ready" && snap.state.pausedOrganizationCount === 1
        );
      });
      expect(runtimeNotifies).toBe(2);
      unsub();
    } finally {
      await client.close();
    }
  });

  test("retries automatically when a new subscriber attaches to a slice in error state", async () => {
    let attempts = 0;
    const transport: EngineTransport = {
      async execute(
        _command: EngineClientCommand,
      ): Promise<EngineClientCommandResult> {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("transient storage error");
        }
        return {
          kind: "sliceSnapshot",
          snapshot: {
            revision: 1,
            slice: "contacts",
            state: { contacts: [] },
          },
        };
      },
    };
    const client = createEngineClient(transport);
    try {
      await expect(client.refreshSlice("contacts")).rejects.toThrow(
        /transient storage error/,
      );
      expect(client.getSnapshot("contacts").status).toBe("error");

      let notified = 0;
      const unsub = client.subscribe("contacts", () => {
        notified += 1;
      });
      await waitUntil(() => client.getSnapshot("contacts").status === "ready");
      expect(attempts).toBe(2);
      expect(notified).toBeGreaterThanOrEqual(1);
      unsub();
    } finally {
      await client.close();
    }
  });

  test("drives directEngineTransport syncNetwork HTTP effects, status events, and abort on close", async () => {
    const engine = openNativeMemoryEngine();
    const fetchedUrls: string[] = [];
    const observedStatuses: EngineWasmSyncStatus[] = [];
    let abortedOnClose = false;
    let resolveSecondFetch: (() => void) | null = null;

    let crawlCount = 0;
    const fetchImpl = (url: string, init?: RequestInit): Promise<Response> => {
      fetchedUrls.push(url);
      if (url.endsWith("/auth/ws-ticket")) {
        return Promise.resolve(
          new Response(JSON.stringify({ ticket: "direct-ticket-1" }), {
            headers: { "content-type": "application/json" },
            status: 200,
          }),
        );
      }
      if (url.endsWith("/containers/parent-lanes/query")) {
        crawlCount += 1;
        if (crawlCount === 1) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                results: [
                  {
                    laneId: "root",
                    page: {
                      hasMore: false,
                      items: [],
                      nextWatermark: null,
                      tombstones: [],
                    },
                  },
                ],
              }),
              {
                headers: { "content-type": "application/json" },
                status: 200,
              },
            ),
          );
        }
      }
      return new Promise<Response>((resolve, reject) => {
        resolveSecondFetch = () => resolve(new Response("{}", { status: 200 }));
        init?.signal?.addEventListener("abort", () => {
          abortedOnClose = true;
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    };

    const client = createEngineClient(
      createDirectEngineTransport(engine, {
        closeHostOnClose: true,
        syncNetwork: {
          createWebSocket: () => new StubWebSocket(),
          fetchImpl,
        },
      }),
    );

    try {
      await client.dispatch({ method: "migrateSchema" });
      const unsubStatus = client.onSyncStatus((status) => {
        observedStatuses.push(status);
      });
      const unsubRuntime = client.subscribe("runtime", () => {});
      await waitUntil(() => client.getSnapshot("runtime").status === "ready");

      await client.dispatch({
        config: {
          apiOrigin: "https://api.example.test",
          deviceId: "dev-direct-1",
          userId: "user-direct-1",
        },
        initialCrawl: true,
        method: "syncStart",
        session: {
          issuedAtMs: Date.now(),
          token: "tok-direct",
          userId: "user-direct-1",
        },
      });

      await waitUntil(() => {
        const snap = client.getSnapshot("runtime");
        return (
          crawlCount >= 1 &&
          observedStatuses.length >= 1 &&
          snap.status === "ready" &&
          snap.state.syncInitialized &&
          snap.state.authenticated &&
          snap.state.treeReady
        );
      });

      // Trigger another crawl whose HTTP request stays pending until close().
      await client.dispatch({ method: "syncNow" });
      await waitUntil(() => crawlCount >= 2);
      expect(resolveSecondFetch).not.toBeNull();

      unsubRuntime();
      unsubStatus();
    } finally {
      await client.close();
    }

    expect(abortedOnClose).toBe(true);
  });

  test("ignores sync callbacks fired after close() and routes throwing callbacks to onSyncError without unhandled rejections", async () => {
    const engine = openNativeMemoryEngine();
    const sockets: StubWebSocket[] = [];
    const syncErrors: string[] = [];
    const syncTraces: string[] = [];
    const unsubscribedTraces: string[] = [];
    let shouldThrowOnWsClose = false;
    const throwingHost = {
      ...engine,
      syncOnWsClose(code?: number) {
        if (shouldThrowOnWsClose) {
          throw new Error("simulated native ws close failure");
        }
        return engine.syncOnWsClose(code);
      },
    };
    const client = createEngineClient(
      createDirectEngineTransport(throwingHost, {
        closeHostOnClose: true,
        syncNetwork: {
          createWebSocket: () => {
            const sock = new StubWebSocket();
            sockets.push(sock);
            return sock;
          },
          fetchImpl: (url) => {
            if (url.endsWith("/auth/ws-ticket")) {
              return Promise.resolve(
                new Response(JSON.stringify({ ticket: "err-ticket" }), {
                  headers: { "content-type": "application/json" },
                  status: 200,
                }),
              );
            }
            return Promise.resolve(new Response("{}", { status: 200 }));
          },
        },
      }),
    );

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      await client.dispatch({ method: "migrateSchema" });
      client.onSyncError((msg) => syncErrors.push(msg));
      client.onSyncTrace?.((msg) => syncTraces.push(msg));
      const unsubscribeTrace = client.onSyncTrace?.((msg) =>
        unsubscribedTraces.push(msg),
      );
      unsubscribeTrace?.();
      await client.dispatch({
        config: {
          apiOrigin: "https://api.example.test",
          deviceId: "dev-err",
          userId: "user-err",
        },
        initialCrawl: false,
        method: "syncStart",
        session: {
          issuedAtMs: Date.now(),
          token: "tok-err",
          userId: "user-err",
        },
      });
      await waitUntil(() => sockets.length === 1);

      // Throwing callback is routed to onSyncError instead of an unhandled rejection,
      // while active onSyncTrace subscribers observe the content-free close code.
      shouldThrowOnWsClose = true;
      sockets[0]?.emitClose(1006, false);
      await waitUntil(() => syncErrors.length === 1);
      expect(syncErrors[0]).toContain("simulated native ws close failure");
      expect(syncTraces).toEqual([
        "WebSocket: disconnected reason=closed code=1006 clean=false",
      ]);
      expect(unsubscribedTraces).toEqual([]);

      // Closing and then firing a late socket close event must not reject or emit traces.
      await client.close();
      sockets[0]?.emitClose(1006, false);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);
      expect(syncTraces).toHaveLength(1);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await client.close();
    }
  });

  test("syncNow protocol validator accepts optional boolean resetBackoff and rejects non-booleans", () => {
    expect(
      isCoLocatedRustEngineRequest({
        id: 1,
        method: "syncNow",
        resetBackoff: true,
      }),
    ).toBe(true);
    expect(
      isCoLocatedRustEngineRequest({
        id: 2,
        method: "syncNow",
        resetBackoff: false,
      }),
    ).toBe(true);
    expect(
      isCoLocatedRustEngineRequest({
        id: 3,
        method: "syncNow",
        resetBackoff: "yes",
      }),
    ).toBe(false);
  });

  test("syncNow protocol validator accepts the item to retry and rejects an empty one", () => {
    const accepts = (retryItemId: unknown) =>
      isCoLocatedRustEngineRequest({ id: 1, method: "syncNow", retryItemId });
    expect(accepts("folder-1")).toBe(true);
    expect(accepts("")).toBe(false);
    expect(accepts(123)).toBe(false);
  });
});
