import { expect, test } from "bun:test";
import { CrossTabOwner } from "../src/crossTabOwner";
import {
  CROSS_TAB_REQUEST_TIMEOUT_MS,
  createCrossTabDatabaseWorker,
} from "../src/crossTabRuntime";
import { WORKER_DISCONNECT_PORT_MESSAGE_TYPE } from "../src/types";
import { DatabaseConnectionLostError } from "../src/workerCrash";
import {
  MockLockManager,
  PortAwareWorker,
  requireCrossTabWorker,
  suspendFirstCrossTabChannel,
  uniqueWorkerUrl,
  waitForMessage,
  waitUntil,
  withCrossTabGlobals,
} from "./crossTabTestHarness";

test("CrossTabOwner rejects expired remote requests and disconnects the client port", async () => {
  const locks = new MockLockManager();
  await withCrossTabGlobals(locks, async () => {
    PortAwareWorker.lastConstructed = null;
    const channel = new BroadcastChannel("test-expired-owner");
    const observer = new BroadcastChannel("test-expired-owner");
    const broadcasts: unknown[] = [];
    observer.addEventListener("message", (event) => {
      broadcasts.push(event.data);
    });
    const localResponses: unknown[] = [];
    const owner = new CrossTabOwner(
      uniqueWorkerUrl("expired-owner"),
      PortAwareWorker,
      channel,
      (_clientId, response) => localResponses.push(response),
      () => undefined,
      () => undefined,
    );
    const worker = PortAwareWorker.lastConstructed as PortAwareWorker | null;
    if (!worker) throw new Error("Expected owner worker");

    try {
      // First request opens the client port normally.
      owner.route(
        "client-a",
        { id: 1, method: "init", params: {} },
        { expiresAt: Date.now() + 10_000, hasClientLock: false },
      );
      await waitUntil(() => localResponses.length === 1);
      expect(worker.portMessages[0]).toHaveLength(1);

      // A late-arriving expired request must NOT reach the worker, must
      // disconnect the client's port to roll back any open transaction, and
      // must broadcast `disconnected` so a throttled sender tab drops out of
      // `bound` immediately.
      owner.route(
        "client-a",
        { id: 2, method: "exec", params: { sql: "INSERT INTO t VALUES (1)" } },
        { expiresAt: Date.now() - 1, hasClientLock: false },
      );
      await waitUntil(() =>
        (worker.portMessages[0] ?? []).some(
          (msg) =>
            Reflect.get(Object(msg), "type") ===
            WORKER_DISCONNECT_PORT_MESSAGE_TYPE,
        ),
      );
      expect(
        (worker.portMessages[0] ?? []).some(
          (msg) => Reflect.get(Object(msg), "id") === 2,
        ),
      ).toBe(false);
      await waitUntil(() =>
        broadcasts.some(
          (msg) =>
            Reflect.get(Object(msg), "type") === "disconnected" &&
            Reflect.get(Object(msg), "clientId") === "client-a",
        ),
      );

      // A follow-up request from that retired clientId must NOT open a fresh
      // uninitialized worker port; it is refused and re-notified.
      const portsBefore = worker.ports.length;
      const disconnectsBefore = broadcasts.filter(
        (msg) => Reflect.get(Object(msg), "type") === "disconnected",
      ).length;
      owner.route(
        "client-a",
        { id: 3, method: "exec", params: { sql: "SELECT 1" } },
        { expiresAt: Date.now() + 10_000, hasClientLock: false },
      );
      expect(worker.ports).toHaveLength(portsBefore);
      await waitUntil(
        () =>
          broadcasts.filter(
            (msg) => Reflect.get(Object(msg), "type") === "disconnected",
          ).length > disconnectsBefore,
      );
    } finally {
      owner.stop();
      observer.close();
      channel.close();
    }
  });
});

test("remote request timeout on a bound client transitions it to lost and disconnects the owner port", async () => {
  const locks = new MockLockManager();
  await withCrossTabGlobals(locks, async () => {
    PortAwareWorker.lastConstructed = null;
    const ownerTab = requireCrossTabWorker(
      createCrossTabDatabaseWorker(uniqueWorkerUrl("owner"), PortAwareWorker),
    );
    const ownerPing = waitForMessage(ownerTab);
    ownerTab.postMessage({ id: 1, method: "ping", params: undefined });
    expect(await ownerPing).toEqual({ id: 1, result: { ok: true } });

    const remoteTab = requireCrossTabWorker(
      createCrossTabDatabaseWorker(uniqueWorkerUrl("remote"), PortAwareWorker),
    );
    try {
      // Open the database so `remoteTab` transitions to `bound`.
      const initReply = waitForMessage(remoteTab);
      remoteTab.postMessage({ id: 1, method: "init", params: {} });
      expect(await initReply).toEqual({ id: 1, result: { ok: true } });

      const ownerWorker =
        PortAwareWorker.lastConstructed as PortAwareWorker | null;
      if (!ownerWorker) throw new Error("Expected owner worker");
      expect(ownerWorker.ports).toHaveLength(2);

      // Intercept setTimeout to fire the cross-tab timeout immediately while
      // the owner channel is suspended, then resume so the disconnect reaches the owner.
      const suspended = suspendFirstCrossTabChannel();
      const errors: unknown[] = [];
      remoteTab.addEventListener("error", (event) => {
        errors.push((event as ErrorEvent).error);
      });

      const originalSetTimeout = globalThis.setTimeout;
      const timeoutCallbacks: (() => void)[] = [];
      globalThis.setTimeout = ((
        fn: (...args: unknown[]) => void,
        ms?: number,
      ) => {
        if (ms === CROSS_TAB_REQUEST_TIMEOUT_MS) {
          timeoutCallbacks.push(() => fn());
          return 0 as unknown as ReturnType<typeof setTimeout>;
        }
        return originalSetTimeout(fn, ms);
      }) as typeof setTimeout;

      try {
        remoteTab.postMessage({
          id: 2,
          method: "exec",
          params: { sql: "BEGIN IMMEDIATE" },
        });
        await waitUntil(() => timeoutCallbacks.length === 1);
        timeoutCallbacks[0]?.();
      } finally {
        globalThis.setTimeout = originalSetTimeout;
      }

      // Bound client must transition to lost (DatabaseConnectionLostError with
      // timeout diagnostic) and refuse follow-up statements instead of continuing
      // on a zombie transaction.
      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(DatabaseConnectionLostError);
      expect(String(errors[0])).toContain("timed out");

      const followUp = waitForMessage(remoteTab);
      remoteTab.postMessage({
        id: 3,
        method: "exec",
        params: { sql: "SELECT 1" },
      });
      expect(await followUp).toMatchObject({
        id: 3,
        result: { ok: false },
      });

      // When the channel resumes, the owner drops the expired request AND
      // disconnects the remote client's port instead of running the late BEGIN.
      suspended.resume();
      await waitUntil(() =>
        (ownerWorker.portMessages[1] ?? []).some(
          (msg) =>
            Reflect.get(Object(msg), "type") ===
            WORKER_DISCONNECT_PORT_MESSAGE_TYPE,
        ),
      );
    } finally {
      remoteTab.close();
      ownerTab.close();
    }
  });
});

test("remote request timeout on an unbound client does not disconnect the owner port or drop sibling replies", async () => {
  const locks = new MockLockManager();
  await withCrossTabGlobals(locks, async () => {
    PortAwareWorker.lastConstructed = null;
    const ownerTab = requireCrossTabWorker(
      createCrossTabDatabaseWorker(uniqueWorkerUrl("owner2"), PortAwareWorker),
    );
    const ownerPing = waitForMessage(ownerTab);
    ownerTab.postMessage({ id: 1, method: "ping", params: undefined });
    expect(await ownerPing).toEqual({ id: 1, result: { ok: true } });

    const remoteTab = requireCrossTabWorker(
      createCrossTabDatabaseWorker(uniqueWorkerUrl("remote2"), PortAwareWorker),
    );
    try {
      const suspended = suspendFirstCrossTabChannel();
      const originalSetTimeout = globalThis.setTimeout;
      const timeoutCallbacks: (() => void)[] = [];
      globalThis.setTimeout = ((
        fn: (...args: unknown[]) => void,
        ms?: number,
      ) => {
        if (ms === CROSS_TAB_REQUEST_TIMEOUT_MS) {
          timeoutCallbacks.push(() => fn());
          return 0 as unknown as ReturnType<typeof setTimeout>;
        }
        return originalSetTimeout(fn, ms);
      }) as typeof setTimeout;

      const replies: unknown[] = [];
      remoteTab.addEventListener("message", (event) => {
        replies.push((event as MessageEvent).data);
      });

      try {
        // Two unbound pings in flight; only the first times out.
        remoteTab.postMessage({ id: 10, method: "ping", params: undefined });
        remoteTab.postMessage({ id: 11, method: "ping", params: undefined });
        await waitUntil(() => timeoutCallbacks.length === 2);
        timeoutCallbacks[0]?.();
      } finally {
        globalThis.setTimeout = originalSetTimeout;
      }

      // First ping timed out; resuming the channel delivers the second ping
      // without disconnecting the unbound client's owner port.
      suspended.resume();
      await waitUntil(() =>
        replies.some((msg) => Reflect.get(Object(msg), "id") === 11),
      );
      expect(replies).toContainEqual({
        id: 10,
        result: {
          message: "Timed out waiting for the database owner tab.",
          ok: false,
        },
      });
      expect(replies).toContainEqual({
        id: 11,
        result: { ok: true },
      });
    } finally {
      remoteTab.close();
      ownerTab.close();
    }
  });
});
