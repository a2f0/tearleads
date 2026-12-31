import { afterEach, expect, test } from "bun:test";
import { rpcOk } from "../../engine/engineProtoWire.testUtils";
import {
  type CreateBrowserRustEngineCoordinatorOptions,
  createBrowserRustEngineCoordinator,
} from "./browserRustEngineCoordinator";
import type { CoLocatedRustEngineCoordinator } from "./coLocatedRustCoordinatorTypes";
import type { CoLocatedRustDedicatedWorker } from "./coLocatedRustWorkerClient";
import type { EngineWaitReason } from "./engineWaitNotice";
import type { CoLocatedEngineOpenOptions } from "./protocol";
import {
  LocalBroadcastHub,
  TestLockManager,
} from "./tests/coLocatedEngine.testUtils";

const OPEN_OPTIONS: CoLocatedEngineOpenOptions = {
  cipher: "chacha20",
  dbName: "engine-releases",
  key: "k",
  persistence: "memory",
  scopeKey: "scope",
};
const OPENED = {
  kind: "opened",
  version: {
    registeredKinds: ["note"],
    schemaVersion: 1,
    tableCount: 1,
    version: "1",
  },
};

/** Answers every request, and notes which worker file got it. */
class FakeWorker implements CoLocatedRustDedicatedWorker {
  static broken = false;
  static asked: string[] = [];
  static last: FakeWorker | null = null;
  private readonly broken = FakeWorker.broken;
  private reported = false;
  private readonly listeners = new Map<string, Set<(event: never) => void>>();

  constructor(private readonly url: string | URL) {
    FakeWorker.last = this;
    if (this.broken) queueMicrotask(() => this.crash());
  }
  crash(): void {
    this.emit("error", new Event("error"));
  }
  addEventListener(type: string, listener: (event: never) => void): void {
    const listeners = this.listeners.get(type) ?? new Set();
    this.listeners.set(type, listeners.add(listener));
    if (type !== "message" || this.broken || this.reported) return;
    this.reported = true;
    const data = { event: "workerStarted" };
    queueMicrotask(() =>
      this.emit("message", new MessageEvent("message", { data })),
    );
  }
  removeEventListener(type: string, listener: (event: never) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  postMessage(request: unknown): void {
    if (this.broken || typeof request !== "object" || !request) return;
    const method = String(Reflect.get(request, "method"));
    FakeWorker.asked.push(`${this.url} ${method}`);
    // Any frame gets an empty message back, which every response decodes.
    const payload =
      method === "open"
        ? OPENED
        : method === "close"
          ? { kind: "closed" }
          : { bytes: rpcOk([]), kind: "rawProto" };
    const data = { id: Reflect.get(request, "id"), ok: true, payload };
    queueMicrotask(() =>
      this.emit("message", new MessageEvent("message", { data })),
    );
  }
  terminate(): void {
    this.listeners.clear();
  }
  private emit(type: string, event: Event): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event as never);
    }
  }
}

/** A lock that another tab keeps. */
class HeldLock extends TestLockManager {
  constructor() {
    super();
    this.held.add("tearleads-rust-engine-lock:engine-releases");
  }
}

interface Tab {
  readonly coordinator: CoLocatedRustEngineCoordinator;
  readonly waits: (EngineWaitReason | null)[];
}
const open = new Set<Tab>();
afterEach(async () => {
  await Promise.all([...open].map(({ coordinator }) => coordinator.close()));
  open.clear();
  FakeWorker.broken = false;
  FakeWorker.asked = [];
});

function browser() {
  const hub = new LocalBroadcastHub();
  const locks = new TestLockManager();
  return async (
    workerUrl: string,
    options: Partial<CreateBrowserRustEngineCoordinatorOptions> = {},
  ): Promise<Tab> => {
    const waits: (EngineWaitReason | null)[] = [];
    const coordinator = createBrowserRustEngineCoordinator({
      createBroadcastChannel: (name) => hub.create(name),
      locks,
      onEngineWait: (reason) => waits.push(reason),
      openOptions: OPEN_OPTIONS,
      retryBaseDelayMs: 1,
      workerConstructor: FakeWorker,
      workerUrl,
      ...options,
    });
    const tab = { coordinator, waits };
    open.add(tab);
    coordinator.start();
    return tab;
  };
}

async function until(done: () => boolean, what: string): Promise<void> {
  const end = performance.now() + 5_000;
  while (!done()) {
    if (performance.now() > end) throw new Error(`Timed out: ${what}`);
    await Bun.sleep(2);
  }
}
const isLeader = ({ coordinator }: Tab) =>
  coordinator.getState().status === "leader";
const version = ({ coordinator }: Tab) =>
  coordinator.execute({ method: "version" });

test("tabs of one release share an engine, also one that may seed", async () => {
  const openTab = browser();
  const first = await openTab("/engine/a/engine-worker.js");
  await version(first);
  const second = await openTab("/engine/a/engine-worker.js", {
    allowLocalSeeding: true,
  });
  await version(second);
  expect(second.coordinator.getState().status).toBe("follower");
  expect(second.waits).toEqual([]);
  const withHash = await openTab(
    "/engine/a/engine-worker.js#allowLocalSeeding=1",
  );
  await version(withHash);
  expect(withHash.coordinator.getState().status).toBe("follower");
  expect(withHash.waits).toEqual([]);
});

test("a tab never uses the engine of another release, and starts its own when it can", async () => {
  const openTab = browser();
  const old = await openTab("/engine/a/engine-worker.js");
  await version(old);
  const fresh = await openTab("/engine/b/engine-worker.js", {
    commandTimeoutMs: 20,
    openTimeoutMs: 20,
  });
  await until(() => fresh.waits.length > 0, "the notice");
  expect(fresh.waits).toEqual(["other-version"]);

  // An edit waits past the usual limit, and reaches no foreign engine.
  FakeWorker.asked = [];
  let answered = false;
  const waiting = version(fresh).then(() => {
    answered = true;
  });
  await Bun.sleep(60);
  expect({ answered, asked: FakeWorker.asked }).toEqual({
    answered: false,
    asked: [],
  });
  await expect(fresh.coordinator.deleteDatabase()).rejects.toThrow(
    "a different version",
  );

  await old.coordinator.close();
  await waiting;
  expect(isLeader(fresh)).toBe(true);
  expect(fresh.waits.at(-1)).toBeNull();
  expect(FakeWorker.asked).toContain("/engine/b/engine-worker.js rawProto");
});

test("an open tab stops when another release takes over", async () => {
  const openTab = browser();
  const leader = await openTab("/engine/a/engine-worker.js");
  await version(leader);
  const next = await openTab("/engine/b/engine-worker.js");
  const follower = await openTab("/engine/a/engine-worker.js");
  await version(follower);

  await leader.coordinator.close();
  await until(() => isLeader(next), "the new release to lead");
  await version(next);
  await until(
    () => follower.waits.at(-1) === "other-version",
    "the follower's notice",
  );
  // It gets its own engine back once the other tab is gone.
  await next.coordinator.close();
  await version(follower);
  expect(isLeader(follower)).toBe(true);
  expect(follower.waits.at(-1)).toBeNull();
});

/** What every release before the lobby listens and speaks on. */
const OLD_CHANNEL = "tearleads-rust-engine:engine-releases";

test("a page from before the lobby finds no leader in a newer engine", async () => {
  const openTab = browser();
  const hub = new LocalBroadcastHub();
  const heard: string[] = [];
  const oldPage = hub.create(OLD_CHANNEL);
  oldPage.addEventListener("message", (event) => {
    heard.push(String(Reflect.get(Object(event.data), "type")));
  });
  const leader = await openTab("/engine/b/engine-worker.js", {
    createBroadcastChannel: (name) => hub.create(name),
  });
  await version(leader);
  await until(() => heard.includes("engine-leader"), "the leader to speak up");
  heard.length = 0;
  FakeWorker.asked = [];
  const { epoch } = { epoch: 0, ...leader.coordinator.getState() };
  const sender = { requestId: "old-1", senderId: "old-page" };
  oldPage.postMessage({ senderId: "old-page", type: "leader-ping" });
  oldPage.postMessage({
    ...sender,
    command: { method: "version" },
    type: "command",
  });
  oldPage.postMessage({
    ...sender,
    epoch,
    scopeKey: OPEN_OPTIONS.scopeKey,
    type: "delete-database",
  });
  await until(() => heard.length > 0, "the answer to the ping");
  // Neither an answer nor a status that the old page could take for its own.
  await version(leader);
  expect(new Set(heard)).toEqual(new Set(["engine-leader"]));
  expect(FakeWorker.asked).toEqual(["/engine/b/engine-worker.js rawProto"]);
  expect(isLeader(leader)).toBe(true);
});

test("a page from before the lobby that takes over is noticed, whatever its epoch", async () => {
  const openTab = browser();
  const hub = new LocalBroadcastHub();
  const createBroadcastChannel = (name: string) => hub.create(name);
  const leader = await openTab("/engine/b/engine-worker.js", {
    createBroadcastChannel,
  });
  await version(leader);
  const follower = await openTab("/engine/b/engine-worker.js", {
    createBroadcastChannel,
    locks: new HeldLock(),
  });
  await version(follower);
  const oldPage = hub.create(OLD_CHANNEL);
  const takesOver = () =>
    oldPage.postMessage({
      epoch: 0,
      leaderId: "old-page",
      scopeKey: OPEN_OPTIONS.scopeKey,
      type: "leader-ready",
    });

  // Our leader is alive, so this one came late: the follower finds it again.
  takesOver();
  await until(() => follower.waits.length === 2, "the follower to recover");
  expect(follower.waits).toEqual(["other-version", null]);
  await version(follower);

  await leader.coordinator.close();
  takesOver();
  await until(() => follower.waits.at(-1) === "other-version", "the notice");
});

test("a leader from before the lobby is another release too", async () => {
  const openTab = browser();
  const hub = new LocalBroadcastHub();
  const channel = hub.create(OLD_CHANNEL);
  channel.addEventListener("message", (event) => {
    if (Reflect.get(Object(event.data), "type") !== "leader-ping") return;
    channel.postMessage({
      epoch: 1,
      leaderId: "old-tab",
      scopeKey: OPEN_OPTIONS.scopeKey,
      type: "leader-ready",
    });
  });
  const fresh = await openTab("/engine/b/engine-worker.js", {
    createBroadcastChannel: (name) => hub.create(name),
    locks: new HeldLock(),
  });
  await until(() => fresh.waits.length > 0, "the notice");
  expect(fresh.waits).toEqual(["other-version"]);
});

test("an engine that cannot start again is reported until it opens", async () => {
  const openTab = browser();
  const leader = await openTab("/engine/a/engine-worker.js");
  await version(leader);
  const tab = await openTab("/engine/a/engine-worker.js");
  await version(tab);

  // Two deploys later its files are gone, and the leading tab closes.
  FakeWorker.broken = true;
  await leader.coordinator.close();
  await until(() => tab.waits.at(-1) === "stopped", "the notice");
  await Bun.sleep(20);
  expect(tab.waits.filter((reason) => reason === "stopped")).toHaveLength(1);

  FakeWorker.broken = false;
  await until(() => tab.waits.at(-1) === null, "the engine to open");
  await version(tab);
});

test("crashes far apart are not reported as a stopped engine", async () => {
  const tab = await browser()("/engine/a/engine-worker.js");
  for (let crash = 1; crash <= 4; crash += 1) {
    await version(tab);
    // Longer than the engine has to run before a crash counts as the first.
    await Bun.sleep(80);
    FakeWorker.last?.crash();
    await until(() => isLeader(tab), "the engine to start again");
  }
  await version(tab);
  expect(tab.waits).not.toContain("stopped");
});

test("an engine that crashes each time it has opened is reported", async () => {
  const tab = await browser()("/engine/a/engine-worker.js", {
    retryBaseDelayMs: 10,
  });
  for (let crash = 1; crash <= 3; crash += 1) {
    await version(tab);
    FakeWorker.last?.crash();
    await until(() => isLeader(tab), "the engine to start again");
  }
  expect(tab.waits).toContain("stopped");
});
