import { expect, test } from "bun:test";
import { createServiceWorkerSource } from "./buildServiceWorker";

type Files = Map<string, string>;

/** The parts of CacheStorage the worker uses, over plain maps. */
function fakeCaches(stored: Map<string, Files>) {
  const pathOf = (request: string | Request) =>
    typeof request === "string" ? request : new URL(request.url).pathname;
  const respond = (body: string | undefined) =>
    body === undefined ? undefined : new Response(body);
  return {
    delete: async (key: string) => stored.delete(key),
    keys: async () => [...stored.keys()],
    match: async (
      request: string | Request,
      options?: { readonly cacheName?: string },
    ) => {
      for (const [key, files] of stored) {
        if (options?.cacheName !== undefined && options.cacheName !== key) {
          continue;
        }
        const body = files.get(pathOf(request));
        if (body !== undefined) return respond(body);
      }
      return undefined;
    },
    open: async (key: string) => {
      const files = stored.get(key) ?? new Map<string, string>();
      stored.set(key, files);
      return {
        delete: async (request: string) => files.delete(pathOf(request)),
      };
    },
  };
}

interface WorkerEvent {
  readonly request?: Request;
  readonly respondWith?: (response: Promise<Response>) => void;
  readonly waitUntil?: (done: Promise<unknown>) => void;
}

function startWorker(
  stored: Map<string, Files>,
  precacheUrls: readonly string[],
) {
  const listeners = new Map<string, (event: WorkerEvent) => void>();
  const self = {
    addEventListener: (type: string, listener: (event: WorkerEvent) => void) =>
      listeners.set(type, listener),
    clients: { claim: async () => undefined },
    location: { origin: "https://app.test" },
  };
  const source = createServiceWorkerSource({
    cacheName: "tearleads-app-web-new",
    precacheUrls,
  });
  new Function("self", "caches", "fetch", source)(
    self,
    fakeCaches(stored),
    async () => new Response("network"),
  );
  return {
    activate: async () => {
      let done: Promise<unknown> = Promise.resolve();
      listeners.get("activate")?.({
        waitUntil: (pending) => {
          done = pending;
        },
      });
      await done;
    },
    get: async (path: string) => {
      let response: Promise<Response> | undefined;
      listeners.get("fetch")?.({
        request: new Request(`https://app.test${path}`),
        respondWith: (pending) => {
          response = pending;
        },
      });
      return (await response)?.text();
    },
  };
}

function storedReleases() {
  return new Map<string, Files>([
    ["another-app", new Map([["/", "another app"]])],
    [
      "tearleads-app-web-oldest",
      new Map([["/tearleads-core-oldest.wasm", "oldest core"]]),
    ],
    [
      "tearleads-app-web-previous",
      new Map([
        ["/", "previous shell"],
        ["/engine-worker.js", "previous engine"],
        ["/tearleads-core-previous.wasm", "previous core"],
      ]),
    ],
    [
      "tearleads-app-web-new",
      new Map([
        ["/", "new shell"],
        ["/engine-worker.js", "new engine"],
        ["/tearleads-core-new.wasm", "new core"],
      ]),
    ],
  ]);
}

const NEW_URLS = ["/", "/engine-worker.js", "/tearleads-core-new.wasm"];

test("a new release keeps only the files that the previous one had alone", async () => {
  const stored = storedReleases();
  const worker = startWorker(stored, NEW_URLS);
  await worker.activate();

  expect([...stored.keys()]).toEqual([
    "another-app",
    "tearleads-app-web-previous",
    "tearleads-app-web-new",
  ]);
  expect([...(stored.get("tearleads-app-web-previous") ?? [])]).toEqual([
    ["/tearleads-core-previous.wasm", "previous core"],
  ]);
  expect(await worker.get("/tearleads-core-previous.wasm")).toBe(
    "previous core",
  );
  expect(await worker.get("/tearleads-core-oldest.wasm")).toBe("network");
});

test("a file both releases name comes from the current one", async () => {
  // Before activation ends, both copies are still there.
  const worker = startWorker(storedReleases(), NEW_URLS);
  expect(await worker.get("/engine-worker.js")).toBe("new engine");
  expect(await worker.get("/tearleads-core-new.wasm")).toBe("new core");
});
