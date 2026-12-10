import { afterEach, describe, expect, test } from "bun:test";
import { createFallbackWorkerEngineClient } from "./electrobunWorkerEngineClient";

const originalBroadcastChannel = globalThis.BroadcastChannel;
const originalLocation = globalThis.location;
const originalNavigator = globalThis.navigator;
const originalWorker = globalThis.Worker;

afterEach(() => {
  Object.defineProperty(globalThis, "BroadcastChannel", {
    configurable: true,
    value: originalBroadcastChannel,
    writable: true,
  });
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: originalLocation,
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

function installStubWorkerEnv(recordedUrls: Array<string | URL>): void {
  class StubWorker {
    readonly listeners = new Set<(event: MessageEvent) => void>();
    constructor(url: string | URL) {
      recordedUrls.push(url);
    }
    addEventListener(type: string, listener: (event: MessageEvent) => void) {
      if (type === "message") this.listeners.add(listener);
    }
    removeEventListener(type: string, listener: (event: MessageEvent) => void) {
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
    terminate() {}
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
}

describe("createFallbackWorkerEngineClient", () => {
  test("selects root /engine-worker.js over http: and relative module URL over views:", async () => {
    const urls: Array<string | URL> = [];
    installStubWorkerEnv(urls);

    Object.defineProperty(globalThis, "location", {
      configurable: true,
      value: { href: "http://127.0.0.1:3002/", protocol: "http:" },
      writable: true,
    });
    const httpClient = await createFallbackWorkerEngineClient({
      dbName: "http-db",
      key: "k",
      persistence: "memory",
      scopeKey: "s-http",
    });
    expect((await httpClient.dispatch({ method: "version" })).kind).toBe(
      "version",
    );
    await httpClient.close();

    Object.defineProperty(globalThis, "location", {
      configurable: true,
      value: { href: "views://mainview/index.html", protocol: "views:" },
      writable: true,
    });
    const viewsClient = await createFallbackWorkerEngineClient({
      dbName: "views-db",
      key: "k",
      persistence: "memory",
      scopeKey: "s-views",
    });
    expect((await viewsClient.dispatch({ method: "version" })).kind).toBe(
      "version",
    );
    await viewsClient.close();

    expect(urls[0]).toBe("/engine-worker.js");
    expect(urls[1]).toBeInstanceOf(URL);
    expect(String(urls[1])).toContain("engine-worker.js");
  });
});
