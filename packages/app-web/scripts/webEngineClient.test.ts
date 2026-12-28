import { afterEach, describe, expect, test } from "bun:test";
import {
  createWebEngineClient,
  createWebSeedAccountEngineClient,
  deleteWebEngineDatabase,
} from "../src/webEngineClient";

const originalBroadcastChannel = globalThis.BroadcastChannel;
const originalNavigator = globalThis.navigator;
const originalWorker = globalThis.Worker;

afterEach(() => {
  delete process.env.BUN_PUBLIC_ENGINE_WORKER_URL;
  Object.defineProperty(globalThis, "BroadcastChannel", {
    configurable: true,
    value: originalBroadcastChannel,
    writable: true,
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: originalNavigator,
    writable: true,
  });
  Object.defineProperty(globalThis, "Worker", {
    configurable: true,
    value: originalWorker,
    writable: true,
  });
});

describe("createWebEngineClient", () => {
  test("creates an EngineClient targeting the development server's /engine-worker.js, forwards blobKey/runtimePeerSeed, and deletes cleanly", async () => {
    const workerCreations: Array<{
      readonly options: WorkerOptions | undefined;
      readonly url: string | URL;
    }> = [];
    const postedRequests: Array<unknown> = [];
    let terminatedCount = 0;

    class StubWorker {
      private readonly listeners = new Set<(event: MessageEvent) => void>();
      constructor(url: string | URL, options?: WorkerOptions) {
        workerCreations.push({ options, url });
        // A worker reports by itself once its script runs.
        queueMicrotask(() => this.emit({ event: "workerStarted" }));
      }
      private emit(data: unknown) {
        for (const listener of this.listeners) {
          listener(new MessageEvent("message", { data }));
        }
      }
      addEventListener(type: string, listener: (event: MessageEvent) => void) {
        if (type === "message") this.listeners.add(listener);
      }
      removeEventListener(
        type: string,
        listener: (event: MessageEvent) => void,
      ) {
        if (type === "message") this.listeners.delete(listener);
      }
      postMessage(raw: unknown) {
        if (typeof raw !== "object" || raw === null) return;
        postedRequests.push(raw);
        const id = Reflect.get(raw, "id");
        const method = Reflect.get(raw, "method");
        const payload =
          method === "open"
            ? { kind: "opened" }
            : method === "close"
              ? { kind: "closed" }
              : method === "delete"
                ? { kind: "deleted" }
                : // Every engine call arrives as an encoded frame; an empty
                  // response message decodes for each of them.
                  { bytes: new Uint8Array([0x0a, 0x00]), kind: "rawProto" };
        queueMicrotask(() => this.emit({ id, ok: true, payload }));
      }
      terminate() {
        terminatedCount += 1;
      }
    }
    class StubBroadcastChannel {
      addEventListener() {}
      removeEventListener() {}
      postMessage() {}
      close() {}
    }

    Object.defineProperty(globalThis, "BroadcastChannel", {
      configurable: true,
      value: StubBroadcastChannel,
      writable: true,
    });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        locks: {
          request: (
            name: string,
            optionsOrCallback:
              | { readonly ifAvailable?: boolean }
              | ((lock: unknown) => Promise<void>),
            maybeCallback?: (lock: unknown) => Promise<void>,
          ) => {
            const cb =
              typeof optionsOrCallback === "function"
                ? optionsOrCallback
                : maybeCallback;
            return cb?.({ name });
          },
        },
      },
      writable: true,
    });
    Object.defineProperty(globalThis, "Worker", {
      configurable: true,
      value: StubWorker,
      writable: true,
    });

    const blobKey = new Uint8Array(32).fill(0x42);
    const client = await createWebEngineClient({
      blobKey,
      dbName: "web-engine-test",
      key: "test-key",
      persistence: "memory",
      runtimePeerSeed: "seed-1",
      scopeKey: "scope-web",
    });
    // Zeroize caller's buffer right after open returns; worker client copied it.
    blobKey.fill(0);

    const res = await client.dispatch({ method: "version" });
    expect(res.kind).toBe("version");
    const openMsg = postedRequests.find(
      (msg) =>
        typeof msg === "object" &&
        msg !== null &&
        Reflect.get(msg, "method") === "open",
    );
    expect(openMsg).toBeDefined();
    if (typeof openMsg === "object" && openMsg !== null) {
      const openOpts = Reflect.get(openMsg, "options");
      expect(Reflect.get(openOpts, "blobKey")).toEqual(
        new Uint8Array(32).fill(0x42),
      );
      expect(Reflect.get(openOpts, "runtimePeerSeed")).toBe("seed-1");
    }

    await client.deleteDatabase?.();
    await deleteWebEngineDatabase({
      dbName: "/app-identity-other.db",
      persistence: "opfs-sahpool",
      scopeKey: "scope-other",
    });

    expect(workerCreations).toEqual([
      { options: { type: "module" }, url: "/engine-worker.js" },
      { options: { type: "module" }, url: "/engine-worker.js" },
    ]);
    expect(terminatedCount).toBe(2);
    expect(postedRequests.at(-1)).toMatchObject({
      method: "delete",
      options: {
        cipher: "chacha20",
        dbName: "/app-identity-other.db",
        persistence: "opfs-sahpool",
        scopeKey: "scope-other",
      },
    });

    // Ephemeral seed-account engine client opens in-memory with allowLocalSeeding
    // opt-in delivered via WorkerOptions.name so Service Worker cache hits keep it.
    const seedClient = await createWebSeedAccountEngineClient();
    const seedVer = await seedClient.dispatch({ method: "version" });
    expect(seedVer.kind).toBe("version");
    expect(workerCreations.at(-1)).toEqual({
      options: { name: "allowLocalSeeding=1", type: "module" },
      url: "/engine-worker.js",
    });
    await seedClient.close();

    // A release names its own worker, in each of the three ways to start one.
    const releaseWorker = "/engine/abc123/engine-worker.js";
    process.env.BUN_PUBLIC_ENGINE_WORKER_URL = releaseWorker;
    workerCreations.length = 0;
    const releaseClient = await createWebEngineClient({
      dbName: "web-engine-release",
      key: "test-key",
      persistence: "memory",
      scopeKey: "scope-release",
    });
    await releaseClient.dispatch({ method: "version" });
    await releaseClient.close();
    const releaseDemoClient = await createWebEngineClient({
      allowLocalSeeding: true,
      dbName: "web-engine-demo-release",
      key: "test-key",
      persistence: "memory",
      scopeKey: "scope-demo-release",
    });
    await releaseDemoClient.dispatch({ method: "version" });
    await releaseDemoClient.close();
    await deleteWebEngineDatabase({
      dbName: "/app-identity-release.db",
      persistence: "opfs-sahpool",
      scopeKey: "scope-release",
    });
    const releaseSeedClient = await createWebSeedAccountEngineClient();
    await releaseSeedClient.dispatch({ method: "version" });
    await releaseSeedClient.close();
    expect(workerCreations).toEqual([
      { options: { type: "module" }, url: releaseWorker },
      {
        options: { name: "allowLocalSeeding=1", type: "module" },
        url: releaseWorker,
      },
      { options: { type: "module" }, url: releaseWorker },
      {
        options: { name: "allowLocalSeeding=1", type: "module" },
        url: releaseWorker,
      },
    ]);
  });
});
