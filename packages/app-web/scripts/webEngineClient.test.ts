import { afterEach, describe, expect, test } from "bun:test";
import { createWebEngineClient } from "../src/webEngineClient";

const originalBroadcastChannel = globalThis.BroadcastChannel;
const originalNavigator = globalThis.navigator;
const originalWorker = globalThis.Worker;

afterEach(() => {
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
  test("creates an EngineClient targeting /engine-worker.js and closes cleanly", async () => {
    const workerUrls: Array<string | URL> = [];
    let terminated = false;

    class StubWorker {
      private readonly listeners = new Set<(event: MessageEvent) => void>();
      constructor(url: string | URL) {
        workerUrls.push(url);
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
        const id = Reflect.get(raw, "id");
        const method = Reflect.get(raw, "method");
        const payload =
          method === "open"
            ? { kind: "opened" }
            : method === "close"
              ? { kind: "closed" }
              : method === "version"
                ? {
                    info: {
                      registeredKinds: ["note"],
                      schemaVersion: 25,
                      tableCount: 74,
                      version: "0.1.0",
                    },
                    kind: "version",
                  }
                : { kind: "void" };
        queueMicrotask(() => {
          for (const listener of this.listeners) {
            listener(
              new MessageEvent("message", { data: { id, ok: true, payload } }),
            );
          }
        });
      }
      terminate() {
        terminated = true;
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
          request: (_name: string, callback: () => Promise<void>) => callback(),
        },
      },
      writable: true,
    });
    Object.defineProperty(globalThis, "Worker", {
      configurable: true,
      value: StubWorker,
      writable: true,
    });

    const client = await createWebEngineClient({
      dbName: "web-engine-test",
      key: "test-key",
      persistence: "memory",
      runtimePeerSeed: "seed-1",
      scopeKey: "scope-web",
    });
    const res = await client.dispatch({ method: "version" });
    expect(res.kind).toBe("version");
    await client.close();

    expect(workerUrls).toEqual(["/engine-worker.js"]);
    expect(terminated).toBe(true);
  });
});
