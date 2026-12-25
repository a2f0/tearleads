import { describe, expect, test } from "bun:test";
import {
  runEngineSyncStart,
  trackForegroundWork,
} from "./engineForegroundWork";
import {
  enqueueClientWorkflow,
  runEngineRemoteAuthWorkflow,
} from "./engineRemoteWorkflow";
import { WorkflowNotStartedError } from "./engineRemoteWorkflowError";
import { fakeWorkflowEngine } from "./engineWorkflowFake.testFixtures";
import { runEngineSyncQueryContainerProjections } from "./org/engineContainerRemoteWorkflow";

const BUSY = new Error(
  "[sync_http_busy] another sync HTTP operation is already in flight",
);

/**
 * An engine whose background sync never stops. Reads start at once, and exclusive
 * workflows are refused until `finishSync`.
 */
function syncingEngine() {
  let syncing = true;
  const fake = fakeWorkflowEngine({
    describe: (active) => ({
      canStartExclusive: !syncing && active.size === 0,
      canStartForegroundConcurrent: true,
      pendingHttpRequestId: syncing ? 0 : null,
    }),
    refuses: (operation, active) =>
      operation === "login" && (syncing || active.size > 0) ? BUSY : null,
  });
  return {
    client: fake.client,
    dispatched: fake.dispatched,
    finishSync() {
      syncing = false;
      fake.emit();
    },
    replaceRuntime() {
      fake.holdToken(null);
    },
    logOut() {
      fake.cancelAll();
      fake.emit({ authenticated: false, lifecycle: "logged_out" });
    },
    settle(operation: string) {
      if (operation === "login") fake.holdToken("token-1");
      fake.end(operation, {
        data: { operation },
        kind: "remoteAuthWorkflow",
        ok: true,
        sensitiveResultAvailable: operation === "login",
      });
    },
  };
}

type Engine = ReturnType<typeof syncingEngine>;

const login = (engine: Engine) =>
  runEngineRemoteAuthWorkflow(engine.client, {
    claimToken: "claim-login-0123456789",
    operation: "login",
  } as unknown as Parameters<typeof runEngineRemoteAuthWorkflow>[1]);
const listSessions = (engine: Engine, signal?: AbortSignal) =>
  runEngineRemoteAuthWorkflow(
    engine.client,
    { operation: "listSessions" },
    { signal },
  );
const signOut = (engine: Engine) =>
  runEngineRemoteAuthWorkflow(engine.client, { operation: "logout" });

/**
 * Starts `run` and gives it time to reach the engine, or to be held back. The
 * promise comes wrapped, since awaiting it bare would wait for the work itself.
 */
async function begin<T>(run: () => Promise<T>, waitMs = 5) {
  const done = run();
  done.catch(() => undefined);
  await Bun.sleep(waitMs);
  return { done };
}

/** Lets the workflow of `operation` that is in flight end, and awaits `caller`. */
async function settle<T>(
  engine: Engine,
  operation: string,
  caller: Promise<T>,
) {
  await Bun.sleep(5);
  engine.settle(operation);
  return caller;
}

/** Interrupting work that has its turn and stays in progress until `release`. */
async function hold(
  engine: Engine,
  lane: typeof enqueueClientWorkflow,
  signal?: AbortSignal,
) {
  const gate = Promise.withResolvers<void>();
  const { done } = await begin(() =>
    lane(engine.client, () => gate.promise, signal),
  );
  return {
    done,
    release() {
      gate.resolve();
      return done;
    },
  };
}

/** Interrupting work that records whether it ran. */
function flagged(engine: Engine, lane: typeof enqueueClientWorkflow) {
  const state = { ran: false, seen: [] as string[] };
  const done = lane(engine.client, async () => {
    state.ran = true;
    state.seen = [...engine.dispatched];
  });
  return { done, state };
}

describe("workflows while background sync runs", () => {
  test("a read does not queue behind a workflow that waits for its turn", async () => {
    const engine = syncingEngine();
    const { done: waiting } = await begin(() => login(engine));
    const reads = [listSessions(engine), listSessions(engine)];
    await settle(engine, "listSessions", Promise.resolve());
    engine.settle("listSessions");
    await Promise.all(reads);

    engine.finishSync();
    expect(await settle(engine, "login", waiting)).toEqual({
      operation: "login",
      token: "token-1",
    });
  });

  test("a sign-out does not queue either", async () => {
    const engine = syncingEngine();
    const { done: waiting } = await begin(() => login(engine), 0);
    expect(await settle(engine, "logout", signOut(engine))).toEqual({
      operation: "logout",
    });
    engine.finishSync();
    await settle(engine, "login", waiting);
  });

  test("exclusive workflows still take turns", async () => {
    const engine = syncingEngine();
    engine.finishSync();
    const first = login(engine);
    const { done: second } = await begin(() => login(engine));
    expect(engine.dispatched).toEqual(["login"]);
    engine.settle("login");
    await first;
    await settle(engine, "login", second);
    expect(engine.dispatched).toEqual(["login", "login"]);
  });

  test("a caller that missed its cancellation ends when sync logs out", async () => {
    const engine = syncingEngine();
    const { done: read } = await begin(() => listSessions(engine));
    engine.logOut();
    await expect(read).rejects.toThrow("sync logged out");
  });
});

describe("work that interrupts the engine", () => {
  test("starting sync ignores a workflow that is only waiting", async () => {
    const engine = syncingEngine();
    const { done: waiting } = await begin(() => login(engine));
    const start = flagged(engine, runEngineSyncStart);
    await start.done;
    expect(start.state.ran).toBe(true);
    engine.finishSync();
    await settle(engine, "login", waiting);
  });

  test("starting sync waits until a sign-in in flight has its token", async () => {
    const engine = syncingEngine();
    engine.finishSync();
    const signIn = login(engine);
    let started = false;
    const { done: starting } = await begin(
      () =>
        runEngineSyncStart(engine.client, async () => {
          started = true;
          engine.replaceRuntime();
        }),
      20,
    );
    expect(started).toBe(false);
    engine.settle("login");
    expect(await signIn).toEqual({ operation: "login", token: "token-1" });
    await starting;
    expect(started).toBe(true);
  });

  test("going offline waits for a read in flight", async () => {
    const engine = syncingEngine();
    const { done: read } = await begin(() => listSessions(engine));
    const offline = flagged(engine, enqueueClientWorkflow);
    await Bun.sleep(20);
    expect(offline.state.ran).toBe(false);
    engine.settle("listSessions");
    await Promise.all([read, offline.done]);
    expect(offline.state.ran).toBe(true);
  });

  test("going offline and starting sync never overlap", async () => {
    const engine = syncingEngine();
    const { done: read } = await begin(() => listSessions(engine));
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

  test("giving up leaves the interrupting work before it protected", async () => {
    const engine = syncingEngine();
    const offline = await hold(engine, enqueueClientWorkflow);
    const caller = new AbortController();
    const start = await hold(engine, runEngineSyncStart, caller.signal);
    caller.abort();
    await expect(start.done).rejects.toThrow("aborted");

    const { done: read } = await begin(() => listSessions(engine), 20);
    expect(engine.dispatched).toEqual([]);
    await offline.release();
    await settle(engine, "listSessions", read);
  });
});

describe("work that starts while the engine is being interrupted", () => {
  test("a read waits for a sync start that is already running", async () => {
    const engine = syncingEngine();
    const start = await hold(engine, runEngineSyncStart);
    const { done: read } = await begin(() => listSessions(engine), 20);
    expect(engine.dispatched).toEqual([]);
    await start.release();
    await settle(engine, "listSessions", read);
  });

  test("steady reads cannot keep the device from going offline", async () => {
    const engine = syncingEngine();
    const { done: first } = await begin(() => listSessions(engine));
    const offline = flagged(engine, enqueueClientWorkflow);
    await Bun.sleep(5);
    // Arrives while going offline is waiting, so it waits in turn.
    const { done: second } = await begin(() => listSessions(engine));
    engine.settle("listSessions");
    await Promise.all([first, offline.done]);
    expect(offline.state.seen).toEqual(["listSessions"]);
    await settle(engine, "listSessions", second);
  });

  test("an aborted caller never starts once interrupting work ends", async () => {
    const engine = syncingEngine();
    const offline = await hold(engine, enqueueClientWorkflow);
    const caller = new AbortController();
    const read = listSessions(engine, caller.signal);
    caller.abort();
    await expect(read).rejects.toThrow("aborted");
    await offline.release();
    await Bun.sleep(5);
    expect(engine.dispatched).toEqual([]);
  });

  test("a sign-out passes interrupting work that waits for a stuck request", async () => {
    const engine = syncingEngine();
    const { done: stuck } = await begin(() => listSessions(engine));
    const offline = flagged(engine, enqueueClientWorkflow);
    await Bun.sleep(5);
    const { done: leaving } = await begin(() => signOut(engine));
    expect(engine.dispatched).toEqual(["listSessions", "logout"]);
    expect(offline.state.ran).toBe(false);
    engine.settle("logout");
    engine.settle("listSessions");
    await Promise.all([leaving, stuck, offline.done]);
    expect(offline.state.ran).toBe(true);
  });

  test("a sign-out waits for interrupting work that is already running", async () => {
    const engine = syncingEngine();
    const start = await hold(engine, runEngineSyncStart);
    const { done: leaving } = await begin(() => signOut(engine), 20);
    expect(engine.dispatched).toEqual([]);
    await start.release();
    await settle(engine, "logout", leaving);
  });
});

test("an attempt never begins for a caller that already gave up", async () => {
  const engine = syncingEngine();
  const caller = new AbortController();
  caller.abort();
  let began = false;
  const attempt = trackForegroundWork(
    engine.client,
    async () => {
      began = true;
    },
    caller.signal,
  );
  await expect(attempt).rejects.toThrow("aborted");
  expect(began).toBe(false);
});

test("a read that may not start any more never reaches the engine", async () => {
  const engine = syncingEngine();
  const read = runEngineSyncQueryContainerProjections(
    engine.client,
    ["ctr-1"],
    false,
    { mayStart: () => false },
  );
  await expect(read).rejects.toBeInstanceOf(WorkflowNotStartedError);
  expect(engine.dispatched).toEqual([]);
});

test("giving up leaves running interrupting work protected from a sign-out", async () => {
  const engine = syncingEngine();
  const offline = await hold(engine, enqueueClientWorkflow);
  const caller = new AbortController();
  const start = await hold(engine, runEngineSyncStart, caller.signal);
  caller.abort();
  await expect(start.done).rejects.toThrow("aborted");

  const { done: leaving } = await begin(() => signOut(engine), 20);
  expect(engine.dispatched).toEqual([]);
  await offline.release();
  await settle(engine, "logout", leaving);
});
