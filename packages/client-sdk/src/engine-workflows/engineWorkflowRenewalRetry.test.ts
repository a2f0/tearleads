import { describe, expect, test } from "bun:test";
import type {
  EngineWasmSyncStatus,
  EngineWasmSyncWorkflowResult,
} from "@tearleads/core/engine-wasm";
import type { EngineClient, EngineClientCommand } from "../engine";
import {
  dispatchAndAwaitWorkflowResult,
  type EngineRemoteWorkflowOptions,
  runEngineRemoteAuthWorkflow,
  runSyncRead,
} from "./engineRemoteWorkflow";

type SessionStanding = NonNullable<EngineWasmSyncStatus["sessionStanding"]>;

/** How the engine ends a workflow it cut short to renew the session. */
const CANCELLED = {
  error: "the session is being renewed",
  errorCode: "session_refresh_required",
  serverMayHaveCommitted: false,
};
/** How it ends a read whose own request the server refused. */
const REFUSED = {
  error: "session expired",
  errorCode: "session_refresh_required",
  status: 401,
};

/**
 * An engine whose session is being renewed. Every workflow starts, and the test
 * ends each one itself.
 */
function renewingEngine() {
  const listeners = new Set<(status: EngineWasmSyncStatus) => void>();
  const dispatched: string[] = [];
  const active = new Map<number, string>();
  let standing: SessionStanding = "renewing";
  let nextId = 1;

  const status = (
    extra: Partial<EngineWasmSyncStatus> = {},
  ): EngineWasmSyncStatus =>
    ({
      activeForegroundWorkflowIds: [...active.keys()],
      activeHttpRequestIds: [...active.keys()],
      authenticated: true,
      canStartForegroundConcurrent: standing !== "renewing",
      effects: [],
      lastWorkflowResult: null,
      lifecycle: "active",
      pendingHttpRequestId: null,
      sessionStanding: standing,
      ...extra,
    }) as unknown as EngineWasmSyncStatus;
  const emit = (next: EngineWasmSyncStatus) => {
    for (const listener of [...listeners]) listener(next);
  };
  /** Ends the workflow of `operation` in flight with `result`. */
  const end = (
    operation: string,
    result: Readonly<Record<string, unknown>>,
  ) => {
    for (const [requestId, name] of active) {
      if (name !== operation) continue;
      active.delete(requestId);
      const lastWorkflowResult = {
        operation,
        requestId,
        ...result,
      } as unknown as EngineWasmSyncWorkflowResult;
      emit(status({ lastWorkflowResult }));
      return;
    }
    throw new Error(`no ${operation} in flight`);
  };

  const client = {
    dispatch(command: EngineClientCommand) {
      const operation =
        command.method === "remoteAuthWorkflow"
          ? command.input.operation
          : command.method;
      dispatched.push(operation);
      if (command.method === "syncStatus") {
        return Promise.resolve({ kind: "syncStatus", status: status() });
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
    /** Ends an auth workflow in failure. */
    fail(operation: string, failure: Readonly<Record<string, unknown>>) {
      end(operation, { kind: "remoteAuthWorkflow", ok: false, ...failure });
    },
    end,
    /** Ends the renewal, leaving the session as `next`. */
    settleRenewal(next: SessionStanding) {
      standing = next;
      emit(status());
    },
    succeed(operation: string) {
      end(operation, {
        data: { operation },
        kind: "remoteAuthWorkflow",
        ok: true,
      });
    },
  };
}

type Engine = ReturnType<typeof renewingEngine>;

/**
 * Starts a read of the sessions, and gives it time to reach the engine. The
 * promise comes wrapped, since awaiting it bare would wait for the read itself.
 */
async function beginRead(
  engine: Engine,
  options?: EngineRemoteWorkflowOptions,
) {
  const read = runEngineRemoteAuthWorkflow(
    engine.client,
    { operation: "listSessions" },
    options,
  );
  read.catch(() => undefined);
  await Bun.sleep(5);
  return { read };
}

describe("a read the engine cut short to renew its session", () => {
  test.each([
    ["was cancelled for the renewal", CANCELLED],
    ["was itself refused by the server", REFUSED],
  ])("runs again after the renewal when it %s", async (_name, failure) => {
    const engine = renewingEngine();
    const { read } = await beginRead(engine);
    engine.fail("listSessions", failure);
    await Bun.sleep(20);
    // It asks how the session stands, and waits while the renewal goes on.
    expect(engine.dispatched).toEqual(["listSessions", "syncStatus"]);

    engine.settleRenewal("usable");
    await Bun.sleep(5);
    expect(engine.dispatched.filter((name) => name === "listSessions")).toEqual(
      ["listSessions", "listSessions"],
    );
    engine.succeed("listSessions");
    expect(await read).toEqual({ operation: "listSessions" });
  });

  test("runs again when it is a sync read, which has no error code", async () => {
    const engine = renewingEngine();
    const command = {
      containerIds: ["ctr-1"],
      method: "syncQueryContainerProjections",
    } as const;
    const read = runSyncRead(
      engine.client,
      "containerProjectionsQuery",
      command,
    );
    await Bun.sleep(5);
    engine.end(command.method, {
      error: CANCELLED.error,
      kind: "containerProjectionsQuery",
      ok: false,
    });
    await Bun.sleep(5);
    engine.settleRenewal("usable");
    await Bun.sleep(5);
    engine.end(command.method, {
      kind: "containerProjectionsQuery",
      ok: true,
      results: [],
    });
    expect((await read).results).toEqual([]);
  });

  test("runs again only once", async () => {
    const engine = renewingEngine();
    const { read } = await beginRead(engine);
    engine.fail("listSessions", CANCELLED);
    await Bun.sleep(5);
    engine.settleRenewal("usable");
    await Bun.sleep(5);
    engine.fail("listSessions", CANCELLED);
    await expect(read).rejects.toThrow(CANCELLED.error);
    expect(engine.dispatched.filter((name) => name === "listSessions")).toEqual(
      ["listSessions", "listSessions"],
    );
  });

  test("fails at once when the renewal ends in a sign-in for the host", async () => {
    const engine = renewingEngine();
    const { read } = await beginRead(engine);
    engine.fail("listSessions", CANCELLED);
    await Bun.sleep(5);
    engine.settleRenewal("sign_in_required");
    await expect(read).rejects.toMatchObject({
      errorCode: "session_refresh_required",
      message: CANCELLED.error,
    });
    // One more status read saw the outcome, and nothing was tried after it.
    expect(engine.dispatched).toEqual([
      "listSessions",
      "syncStatus",
      "syncStatus",
    ]);
  });

  test("fails at once when the session already needs a sign-in", async () => {
    const engine = renewingEngine();
    engine.settleRenewal("sign_in_required");
    const { read } = await beginRead(engine);
    engine.fail("listSessions", REFUSED);
    await expect(read).rejects.toMatchObject({ status: 401 });
    expect(engine.dispatched).toEqual(["listSessions", "syncStatus"]);
  });

  test("fails with the engine's answer when the renewal outlasts the caller", async () => {
    const engine = renewingEngine();
    const { read } = await beginRead(engine, { timeoutMs: 40 });
    engine.fail("listSessions", CANCELLED);
    await expect(read).rejects.toThrow(CANCELLED.error);
    expect(engine.dispatched).toEqual(["listSessions", "syncStatus"]);
  });

  test("ends for a caller that gives up during the renewal", async () => {
    const engine = renewingEngine();
    const caller = new AbortController();
    const { read } = await beginRead(engine, { signal: caller.signal });
    engine.fail("listSessions", CANCELLED);
    await Bun.sleep(5);
    caller.abort();
    await expect(read).rejects.toThrow("aborted");
    engine.settleRenewal("usable");
    await Bun.sleep(5);
    expect(engine.dispatched).toEqual(["listSessions", "syncStatus"]);
  });
});

describe("a workflow that is not run again after a renewal", () => {
  test("a read whose request may have changed the server", async () => {
    const engine = renewingEngine();
    const { read } = await beginRead(engine);
    engine.fail("listSessions", { ...CANCELLED, serverMayHaveCommitted: true });
    await expect(read).rejects.toMatchObject({ serverMayHaveCommitted: true });
    expect(engine.dispatched).toEqual(["listSessions"]);
  });

  test("a workflow that runs alone", async () => {
    const engine = renewingEngine();
    const revoke = runEngineRemoteAuthWorkflow(engine.client, {
      operation: "revokeSession",
      sessionId: "a".repeat(64),
    });
    revoke.catch(() => undefined);
    await Bun.sleep(5);
    engine.fail("revokeSession", CANCELLED);
    await expect(revoke).rejects.toThrow(CANCELLED.error);
    engine.settleRenewal("usable");
    await Bun.sleep(5);
    expect(engine.dispatched).toEqual(["revokeSession"]);
  });

  test("a workflow whose answer arrives as its caller gives up", async () => {
    const engine = renewingEngine();
    engine.settleRenewal("usable");
    const caller = new AbortController();
    // Dispatched directly, since the policy wrapper above it races the abort.
    const answered =
      dispatchAndAwaitWorkflowResult<EngineWasmSyncWorkflowResult>({
        client: engine.client,
        command: {
          input: { operation: "listSessions" },
          method: "remoteAuthWorkflow",
        },
        match: (result): result is EngineWasmSyncWorkflowResult =>
          result.kind === "remoteAuthWorkflow",
        operationLabel: "listSessions",
        signal: caller.signal,
      });
    await Bun.sleep(5);
    engine.succeed("listSessions");
    caller.abort();
    expect((await answered).ok).toBe(true);
    expect(engine.dispatched).toEqual(["listSessions"]);
  });

  test("a read that failed for another reason", async () => {
    const engine = renewingEngine();
    const { read } = await beginRead(engine);
    engine.fail("listSessions", { error: "boom", errorCode: "internal" });
    await expect(read).rejects.toThrow("boom");
    expect(engine.dispatched).toEqual(["listSessions"]);
  });
});
