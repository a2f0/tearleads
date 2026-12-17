import { describe, expect, test } from "bun:test";
import type {
  EngineWasmSyncStatus,
  EngineWasmSyncWorkflowResult,
} from "@tearleads/core/engine-wasm";
import type { EngineClient, EngineClientCommand } from "../engine";
import { runEngineSyncStart } from "./engineForegroundWork";
import {
  enqueueClientWorkflow,
  runEngineRemoteAuthWorkflow,
} from "./engineRemoteWorkflow";

const BUSY = new Error(
  "[sync_http_busy] another sync HTTP operation is already in flight",
);

/**
 * An engine whose background sync never stops. Reads start at once, and exclusive
 * workflows are refused until `finishSync`.
 */
function syncingEngine() {
  const listeners = new Set<(status: EngineWasmSyncStatus) => void>();
  const dispatched: string[] = [];
  const active = new Map<number, string>();
  let syncing = true;
  let nextId = 1;
  // A finished sign-in's token stays in the engine until it is claimed.
  let heldToken: string | null = null;

  const status = (
    extra: Partial<EngineWasmSyncStatus> = {},
  ): EngineWasmSyncStatus =>
    ({
      activeForegroundWorkflowIds: [...active.keys()],
      activeHttpRequestIds: [...active.keys()],
      authenticated: true,
      canStartExclusive: !syncing && active.size === 0,
      canStartForegroundConcurrent: true,
      effects: [],
      lastWorkflowResult: null,
      lifecycle: "active",
      pendingHttpRequestId: syncing ? 0 : null,
      ...extra,
    }) as unknown as EngineWasmSyncStatus;
  const emit = (next: EngineWasmSyncStatus) => {
    for (const listener of [...listeners]) listener(next);
  };
  const settle = (operation: string) => {
    for (const [requestId, name] of active) {
      if (name !== operation) continue;
      active.delete(requestId);
      if (operation === "login") heldToken = "token-1";
      const lastWorkflowResult = {
        data: { operation },
        kind: "remoteAuthWorkflow",
        ok: true,
        operation,
        requestId,
        sensitiveResultAvailable: operation === "login",
      } as unknown as EngineWasmSyncWorkflowResult;
      emit(status({ lastWorkflowResult }));
      return;
    }
    throw new Error(`no ${operation} in flight`);
  };

  const client = {
    dispatch(command: EngineClientCommand) {
      if (command.method === "takeRemoteWorkflowResult") {
        const result = {
          data: { token: heldToken },
          found: heldToken !== null,
        };
        heldToken = null;
        return Promise.resolve({ kind: "remoteWorkflowResult", result });
      }
      if (command.method !== "remoteAuthWorkflow") {
        dispatched.push(command.method);
        return Promise.resolve({ kind: "syncStatus", status: status() });
      }
      const { operation } = command.input;
      dispatched.push(operation);
      if (operation === "login" && (syncing || active.size > 0)) {
        return Promise.reject(BUSY);
      }
      const requestId = nextId++;
      active.set(requestId, operation);
      const effects = [{ requestId, type: "sendHttp" }];
      return Promise.resolve({
        kind: "syncStatus",
        status: status({ effects } as unknown as Partial<EngineWasmSyncStatus>),
      });
    },
    onSyncStatus(listener: (next: EngineWasmSyncStatus) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as EngineClient;
  return {
    client,
    dispatched,
    finishSync() {
      syncing = false;
      emit(status());
    },
    replaceRuntime() {
      heldToken = null;
    },
    logOut() {
      active.clear();
      emit(status({ authenticated: false, lifecycle: "logged_out" }));
    },
    settle,
  };
}

const login = (client: EngineClient) =>
  runEngineRemoteAuthWorkflow(client, {
    claimToken: "claim-login-0123456789",
    operation: "login",
  } as unknown as Parameters<typeof runEngineRemoteAuthWorkflow>[1]);
const listSessions = (client: EngineClient) =>
  runEngineRemoteAuthWorkflow(client, { operation: "listSessions" });

describe("workflows while background sync runs", () => {
  test("a read does not queue behind a workflow that waits for its turn", async () => {
    const engine = syncingEngine();
    const waiting = login(engine.client);
    await Bun.sleep(5);
    const reads = [listSessions(engine.client), listSessions(engine.client)];
    await Bun.sleep(5);
    engine.settle("listSessions");
    engine.settle("listSessions");
    await Promise.all(reads);

    engine.finishSync();
    await Bun.sleep(5);
    engine.settle("login");
    expect(await waiting).toEqual({ operation: "login", token: "token-1" });
  });

  test("a sign-out does not queue either", async () => {
    const engine = syncingEngine();
    const waiting = login(engine.client);
    waiting.catch(() => undefined);
    const signOut = runEngineRemoteAuthWorkflow(engine.client, {
      operation: "logout",
    });
    await Bun.sleep(5);
    engine.settle("logout");
    expect(await signOut).toEqual({ operation: "logout" });
    engine.finishSync();
    await Bun.sleep(5);
    engine.settle("login");
    await waiting;
  });

  test("exclusive workflows still take turns", async () => {
    const engine = syncingEngine();
    engine.finishSync();
    const first = login(engine.client);
    const second = login(engine.client);
    await Bun.sleep(5);
    expect(engine.dispatched).toEqual(["login"]);
    engine.settle("login");
    await first;
    await Bun.sleep(5);
    engine.settle("login");
    await second;
    expect(engine.dispatched).toEqual(["login", "login"]);
  });

  test("a caller that missed its cancellation ends when sync logs out", async () => {
    const engine = syncingEngine();
    const read = listSessions(engine.client);
    await Bun.sleep(5);
    engine.logOut();
    await expect(read).rejects.toThrow("sync logged out");
  });
});

describe("work that interrupts the engine", () => {
  test("starting sync ignores a workflow that is only waiting", async () => {
    const engine = syncingEngine();
    const waiting = login(engine.client);
    await Bun.sleep(5);
    let started = false;
    await runEngineSyncStart(engine.client, async () => {
      started = true;
    });
    expect(started).toBe(true);
    engine.finishSync();
    await Bun.sleep(5);
    engine.settle("login");
    await waiting;
  });

  test("starting sync waits until a sign-in in flight has its token", async () => {
    const engine = syncingEngine();
    engine.finishSync();
    const signIn = login(engine.client);
    let started = false;
    const starting = runEngineSyncStart(engine.client, async () => {
      started = true;
      engine.replaceRuntime();
    });
    await Bun.sleep(20);
    expect(started).toBe(false);
    engine.settle("login");
    expect(await signIn).toEqual({ operation: "login", token: "token-1" });
    await starting;
    expect(started).toBe(true);
  });

  test("going offline waits for a read in flight", async () => {
    const engine = syncingEngine();
    const read = listSessions(engine.client);
    await Bun.sleep(5);
    let offline = false;
    const goingOffline = enqueueClientWorkflow(engine.client, async () => {
      offline = true;
    });
    await Bun.sleep(20);
    expect(offline).toBe(false);
    engine.settle("listSessions");
    await Promise.all([read, goingOffline]);
    expect(offline).toBe(true);
  });

  test("going offline and starting sync never overlap", async () => {
    const engine = syncingEngine();
    const read = listSessions(engine.client);
    await Bun.sleep(5);
    const order: string[] = [];
    const step = (name: string) => async () => {
      order.push(`${name} began`);
      await Bun.sleep(5);
      order.push(`${name} ended`);
    };
    // Both wait for the same read, so both could see it end at once.
    const both = [
      enqueueClientWorkflow(engine.client, step("offline")),
      runEngineSyncStart(engine.client, step("start")),
    ];
    engine.settle("listSessions");
    await Promise.all([read, ...both]);
    expect(order).toEqual([
      "offline began",
      "offline ended",
      "start began",
      "start ended",
    ]);
  });
});

describe("work that starts while the engine is being interrupted", () => {
  test("a read waits for a sync start that is already running", async () => {
    const engine = syncingEngine();
    const starting = Promise.withResolvers<void>();
    const start = runEngineSyncStart(engine.client, () => starting.promise);
    await Bun.sleep(5);
    const read = listSessions(engine.client);
    await Bun.sleep(20);
    expect(engine.dispatched).toEqual([]);
    starting.resolve();
    await start;
    await Bun.sleep(5);
    engine.settle("listSessions");
    await read;
  });

  test("steady reads cannot keep the device from going offline", async () => {
    const engine = syncingEngine();
    const first = listSessions(engine.client);
    await Bun.sleep(5);
    const dispatchedWhenOffline: string[][] = [];
    const goingOffline = enqueueClientWorkflow(engine.client, async () => {
      dispatchedWhenOffline.push([...engine.dispatched]);
    });
    await Bun.sleep(5);
    // Arrives while going offline is waiting, so it waits in turn.
    const second = listSessions(engine.client);
    await Bun.sleep(5);
    engine.settle("listSessions");
    await Promise.all([first, goingOffline]);
    expect(dispatchedWhenOffline).toEqual([["listSessions"]]);
    await Bun.sleep(5);
    engine.settle("listSessions");
    await second;
  });

  test("an aborted caller never starts once interrupting work ends", async () => {
    const engine = syncingEngine();
    const offline = Promise.withResolvers<void>();
    const goingOffline = enqueueClientWorkflow(
      engine.client,
      () => offline.promise,
    );
    await Bun.sleep(5);
    const caller = new AbortController();
    const read = runEngineRemoteAuthWorkflow(
      engine.client,
      { operation: "listSessions" },
      { signal: caller.signal },
    );
    caller.abort();
    await expect(read).rejects.toThrow("aborted");
    offline.resolve();
    await goingOffline;
    await Bun.sleep(5);
    expect(engine.dispatched).toEqual([]);
  });
});

test("interrupting work that gives up leaves the work before it protected", async () => {
  const engine = syncingEngine();
  const offline = Promise.withResolvers<void>();
  const goingOffline = enqueueClientWorkflow(
    engine.client,
    () => offline.promise,
  );
  await Bun.sleep(5);
  const caller = new AbortController();
  const start = runEngineSyncStart(
    engine.client,
    async () => {},
    caller.signal,
  );
  await Bun.sleep(5);
  caller.abort();
  await expect(start).rejects.toThrow("aborted");

  const read = listSessions(engine.client);
  await Bun.sleep(20);
  expect(engine.dispatched).toEqual([]);
  offline.resolve();
  await goingOffline;
  await Bun.sleep(5);
  engine.settle("listSessions");
  await read;
});
