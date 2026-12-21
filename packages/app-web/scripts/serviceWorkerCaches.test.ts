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
        put: async (request: string, response: Response) => {
          files.set(pathOf(request), await response.text());
        },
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
  network: (
    request: Request,
    init?: RequestInit,
  ) => Promise<Response> = async () => new Response("network"),
  wait: (done: () => void, ms: number) => unknown = setTimeout,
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
  new Function("self", "caches", "fetch", "setTimeout", source)(
    self,
    fakeCaches(stored),
    network,
    wait,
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
    get: async (path: string, init?: RequestInit, mode?: "navigate") => {
      let response: Promise<Response> | undefined;
      const pending: Promise<unknown>[] = [];
      const request = new Request(`https://app.test${path}`, init);
      // A page cannot create such a request, only the browser can.
      if (mode) Object.defineProperty(request, "mode", { value: mode });
      listeners.get("fetch")?.({
        request,
        respondWith: (answer) => {
          response = answer;
        },
        waitUntil: (work) => pending.push(work),
      });
      const body = await (await response)?.text();
      await Promise.all(pending);
      return body;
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
        ["/engine/previous/engine-worker.js", "previous engine"],
        ["/pdf.worker.js", "previous PDF worker"],
        ["/tearleads-core-previous.wasm", "previous core"],
      ]),
    ],
    [
      "tearleads-app-web-new",
      new Map([
        ["/", "new shell"],
        ["/engine/new/engine-worker.js", "new engine"],
        ["/pdf.worker.js", "new PDF worker"],
        ["/tearleads-core-new.wasm", "new core"],
      ]),
    ],
  ]);
}

const NEW_URLS = [
  "/",
  "/engine/new/engine-worker.js",
  "/pdf.worker.js",
  "/tearleads-core-new.wasm",
];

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
    ["/engine/previous/engine-worker.js", "previous engine"],
    ["/tearleads-core-previous.wasm", "previous core"],
  ]);
  // A page of either release starts its own engine.
  expect(await worker.get("/engine/previous/engine-worker.js")).toBe(
    "previous engine",
  );
  expect(await worker.get("/engine/new/engine-worker.js")).toBe("new engine");
  expect(await worker.get("/tearleads-core-previous.wasm")).toBe(
    "previous core",
  );
  expect(await worker.get("/tearleads-core-oldest.wasm")).toBe("network");
});

test("a file both releases name comes from the current one", async () => {
  // Before activation ends, both copies are still there.
  const worker = startWorker(storedReleases(), NEW_URLS);
  expect(await worker.get("/pdf.worker.js")).toBe("new PDF worker");
  expect(await worker.get("/tearleads-core-new.wasm")).toBe("new core");
});

test("the release before a rollback target is recognized by its app shell", async () => {
  // Releases "previous", "oldest", "previous" again, then "new". The rollback
  // reused the first cache, so "oldest" is the later one by age alone.
  const releases = storedReleases();
  const stored = new Map<string, Files>();
  for (const key of ["previous", "oldest", "failed", "new"]) {
    const name = `tearleads-app-web-${key}`;
    stored.set(name, releases.get(name) ?? new Map());
  }
  await startWorker(stored, NEW_URLS).activate();
  expect([...stored.keys()]).toEqual([
    "tearleads-app-web-previous",
    "tearleads-app-web-new",
  ]);
});

test("a retry replaces a damaged copy, and uses it without a server", async () => {
  const retry = { cache: "reload" } as const;
  const core = "/tearleads-core-new.wasm";
  const online = startWorker(storedReleases(), NEW_URLS);
  expect(await online.get(core)).toBe("new core");
  expect(await online.get(core, retry)).toBe("network");
  expect(await online.get(core)).toBe("network");
  // Only the page core is replaced: its name says which release it is from.
  expect(await online.get("/pdf.worker.js", retry)).toBe("network");
  expect(await online.get("/pdf.worker.js")).toBe("new PDF worker");

  const offline = startWorker(storedReleases(), NEW_URLS, async () => {
    throw new TypeError("Failed to fetch");
  });
  expect(await offline.get(core, retry)).toBe("new core");
  const gone = startWorker(
    storedReleases(),
    NEW_URLS,
    async () => new Response("missing", { status: 404 }),
  );
  expect(await gone.get("/tearleads-core-previous.wasm", retry)).toBe(
    "previous core",
  );
});

/** A server that takes the request and never finishes, and the limit's clock. */
function hangingServer(answer?: Response) {
  const signals: (AbortSignal | null | undefined)[] = [];
  const limits: { readonly end: () => void; readonly ms: number }[] = [];
  return {
    limits,
    network: (_request: Request, init?: RequestInit) => {
      signals.push(init?.signal);
      return answer
        ? Promise.resolve(answer)
        : new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError")),
            );
          });
    },
    signals,
    wait: (end: () => void, ms: number) => limits.push({ end, ms }),
  };
}

test("a page load gets the cached shell once the server has been silent for 3 seconds", async () => {
  const headersOnly = new Response(new ReadableStream({ start: () => {} }));
  for (const answer of [undefined, headersOnly]) {
    const server = hangingServer(answer);
    const worker = startWorker(
      storedReleases(),
      NEW_URLS,
      server.network,
      server.wait,
    );
    const loaded = worker.get("/app/notes", {}, "navigate");
    expect(server.limits.map(({ ms }) => ms)).toEqual([3_000]);
    expect(server.signals[0]?.aborted).toBe(false);
    server.limits[0]?.end();
    expect(await loaded).toBe("new shell");
    expect(server.signals[0]?.aborted).toBe(true);
  }
});

test("a page load prefers the network, and waits for it without a cached shell", async () => {
  const navigate = ["/app/notes", {}, "navigate"] as const;
  const online = startWorker(storedReleases(), NEW_URLS);
  expect(await online.get(...navigate)).toBe("network");
  const offline = startWorker(storedReleases(), NEW_URLS, async () => {
    throw new TypeError("Failed to fetch");
  });
  expect(await offline.get(...navigate)).toBe("new shell");

  const late = Promise.withResolvers<Response>();
  const slow = startWorker(
    new Map(),
    NEW_URLS,
    () => late.promise,
    (end) => end(),
  );
  const loaded = slow.get(...navigate);
  await Bun.sleep(5);
  late.resolve(new Response("late page"));
  expect(await loaded).toBe("late page");
});
