import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { rpcOk } from "../../engine/engineProtoWire.testUtils";
import type { CoLocatedRustEngineCoordinator } from "./coLocatedRustCoordinatorTypes";
import { createCoLocatedRustEngineCoordinator } from "./coLocatedRustEngineCoordinator";
import type { CoLocatedRustDedicatedWorker } from "./coLocatedRustWorkerClient";
import { registerCoLocatedRustEngineWorker } from "./engineWorkerEntrypoint";
import { TestLockManager, waitUntil } from "./tests/coLocatedEngine.testUtils";

const LOAD_LIMIT_MS = 40;
const OPENED = {
  kind: "opened",
  version: {
    registeredKinds: ["note"],
    schemaVersion: 1,
    tableCount: 1,
    version: "1",
  },
};

/** When a worker's script runs or fails, and how long its database opens. */
interface Script {
  readonly breaksAfterMs?: number;
  /** The browser refuses to create the worker. */
  readonly isRefused?: true;
  readonly opensAfterMs?: number;
  readonly runsAfterMs?: number;
}
const READY: Script = { runsAfterMs: 0 };
const LOST: Script = {};
const SLOW: Script = { runsAfterMs: 4 * LOAD_LIMIT_MS };

/** A worker that follows a script, and writes down what happens to it. */
class ScriptedWorker implements CoLocatedRustDedicatedWorker {
  private readonly events = new EventTarget();

  constructor(
    private readonly name: string,
    private readonly script: Script,
    private readonly log: string[],
  ) {
    const { breaksAfterMs, runsAfterMs } = script;
    if (runsAfterMs !== undefined) {
      setTimeout(() => this.answer({ event: "workerStarted" }), runsAfterMs);
    }
    if (breaksAfterMs !== undefined) {
      setTimeout(
        () => this.events.dispatchEvent(new ErrorEvent("error")),
        breaksAfterMs,
      );
    }
  }
  addEventListener(type: string, listener: unknown): void {
    this.events.addEventListener(type, listener as EventListener);
  }
  removeEventListener(type: string, listener: unknown): void {
    this.events.removeEventListener(type, listener as EventListener);
  }
  postMessage({
    id,
    method,
  }: {
    readonly id: number;
    readonly method: string;
  }): void {
    this.log.push(`${method} ${this.name}`);
    // Any frame gets an empty message back, which every response decodes.
    const payload =
      method === "open"
        ? OPENED
        : method === "delete"
          ? { kind: "deleted" }
          : { bytes: rpcOk([]), kind: "rawProto" };
    const delay = method === "open" ? (this.script.opensAfterMs ?? 0) : 0;
    setTimeout(() => this.answer({ id, ok: true, payload }), delay);
  }
  terminate(): void {
    this.log.push(`end ${this.name}`);
  }
  private answer(data: unknown): void {
    this.events.dispatchEvent(new MessageEvent("message", { data }));
  }
}

let tab: CoLocatedRustEngineCoordinator | undefined;
afterEach(() => tab?.terminateNow?.());

/** Opens a tab whose first, second, ... worker follows the script named so. */
function openTab(scripts: Record<string, Script>, openTimeoutMs = 4_000) {
  const log: string[] = [];
  const names = Object.keys(scripts);
  let asked = 0;
  const coordinator = createCoLocatedRustEngineCoordinator({
    createWorker: () => {
      const name = names[asked] ?? "unwanted";
      asked += 1;
      const script = scripts[name] ?? LOST;
      log.push(`ask ${name}`);
      if (script.isRefused) throw new Error("SecurityError");
      return new ScriptedWorker(name, script, log);
    },
    locks: new TestLockManager(),
    openOptions: {
      cipher: "chacha20",
      dbName: "engine-load",
      key: "k",
      persistence: "memory",
      scopeKey: "scope",
    },
    openTimeoutMs,
    retryBaseDelayMs: 5_000,
    workerLoadLimitMs: LOAD_LIMIT_MS,
  });
  tab = coordinator;
  coordinator.start();
  const steps = () => log.filter((step) => !step.startsWith("rawProto"));
  return { coordinator, steps };
}

function leaderWorker(coordinator: CoLocatedRustEngineCoordinator) {
  const state = coordinator.getState();
  return state.status === "leader" ? state.worker : state.status;
}

describe("a tab that waits for its worker", () => {
  test("asks once more if the first request was lost, and has its engine", async () => {
    const { coordinator, steps } = openTab({ first: LOST, second: READY });
    expect(leaderWorker(coordinator)).toBe("loading");
    const startedAt = performance.now();
    await coordinator.execute({ method: "version" });
    // Well before the 4 s after which a silent worker counts as failed.
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    expect(steps()).toEqual([
      "ask first",
      "ask second",
      "end first",
      "open second",
    ]);
    expect(coordinator.getState()).toMatchObject({
      epoch: 1,
      retryAttempt: 0,
      worker: "running",
    });
  });

  test("keeps a slow first worker that comes before the second", async () => {
    const { coordinator, steps } = openTab({ first: SLOW, second: LOST });
    await waitUntil(() => leaderWorker(coordinator) === "loading-again");
    await coordinator.execute({ method: "version" });
    expect(steps()).toEqual([
      "ask first",
      "ask second",
      "end second",
      "open first",
    ]);
  });

  test("never opens the database twice when both workers come", async () => {
    const { coordinator, steps } = openTab({ first: SLOW, second: READY });
    await coordinator.execute({ method: "version" });
    // The first one's script runs only now.
    await Bun.sleep(5 * LOAD_LIMIT_MS);
    expect(steps()).toEqual([
      "ask first",
      "ask second",
      "end first",
      "open second",
    ]);
  });

  test("gives the repeat the whole time, and does not ask a third time", async () => {
    const openTimeoutMs = 5 * LOAD_LIMIT_MS;
    const startedAt = performance.now();
    const { coordinator, steps } = openTab(
      { first: LOST, second: LOST },
      openTimeoutMs,
    );
    await waitUntil(() => coordinator.getState().status === "failed");
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(
      LOAD_LIMIT_MS + openTimeoutMs - 5,
    );
    expect(steps()).toEqual([
      "ask first",
      "ask second",
      "end first",
      "end second",
    ]);
  });

  test("does not ask again for a worker that runs but opens slowly", async () => {
    const { coordinator, steps } = openTab({
      first: { opensAfterMs: 4 * LOAD_LIMIT_MS, runsAfterMs: 0 },
    });
    await coordinator.execute({ method: "version" });
    expect(steps()).toEqual(["ask first", "open first"]);
  });

  test("goes on with the other worker when one of two breaks", async () => {
    const { coordinator, steps } = openTab({
      first: SLOW,
      second: { breaksAfterMs: LOAD_LIMIT_MS },
    });
    await coordinator.execute({ method: "version" });
    expect(steps()).toEqual([
      "ask first",
      "ask second",
      "end second",
      "open first",
    ]);
  });

  test("keeps the first worker when a second one cannot be created", async () => {
    const { coordinator, steps } = openTab({
      first: SLOW,
      second: { isRefused: true },
    });
    await coordinator.execute({ method: "version" });
    expect(steps()).toEqual(["ask first", "ask second", "open first"]);
  });

  test("fails with a reason when its only worker breaks", async () => {
    const { coordinator, steps } = openTab({ first: { breaksAfterMs: 0 } });
    await waitUntil(() => coordinator.getState().status === "failed");
    expect(coordinator.getState()).toMatchObject({
      reason: "Co-located Rust engine worker crashed.",
    });
    expect(steps()).toEqual(["ask first", "end first"]);
  });

  test("ends both workers when it closes before one reports", async () => {
    const { coordinator, steps } = openTab({ first: SLOW, second: LOST });
    await waitUntil(() => leaderWorker(coordinator) === "loading-again");
    await coordinator.close();
    await Bun.sleep(5 * LOAD_LIMIT_MS);
    expect(steps()).toEqual([
      "ask first",
      "ask second",
      "end first",
      "end second",
    ]);
  });

  test("deletes the database once a worker can do it", async () => {
    const { coordinator, steps } = openTab({ first: LOST, second: READY });
    await coordinator.deleteDatabase();
    expect(steps().slice(0, 5)).toEqual([
      "ask first",
      "ask second",
      "end first",
      "open second",
      "delete second",
    ]);
  });
});

test("the worker reports once it listens, before it loads anything", async () => {
  const steps: unknown[] = [];
  const fetched = spyOn(globalThis, "fetch");
  const compiled = spyOn(WebAssembly, "compileStreaming");
  const host = registerCoLocatedRustEngineWorker({
    addEventListener: (type) => steps.push(type),
    postMessage: (message) => steps.push(message),
  });
  try {
    expect(steps).toEqual(["message", { event: "workerStarted" }]);
    await Bun.sleep(5);
    expect(fetched).not.toHaveBeenCalled();
    expect(compiled).not.toHaveBeenCalled();
    expect(host.state.status).not.toBe("open");
  } finally {
    fetched.mockRestore();
    compiled.mockRestore();
    host.dispose();
  }
});
