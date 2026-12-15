import { createBrowserRustEngineCoordinator } from "@tearleads/client-sdk/sqlite";

// A dedicated co-located Rust engine worker with local in-process lock and
// channel doubles keeps unrelated cross-tab Web Locks and coordination channels
// out of the back/forward cache eviction test, while the coordinator still
// opens the real /engine-worker.js OPFS worker and the cached-page eviction
// BroadcastChannel.
const coordinator = createBrowserRustEngineCoordinator({
  createBroadcastChannel: () => ({
    addEventListener() {},
    close() {},
    postMessage() {},
    removeEventListener() {},
  }),
  locks: {
    async request(_name, callback) {
      await callback({});
    },
  },
  openOptions: {
    cipher: "chacha20",
    dbName: "cache-eviction",
    key: "0".repeat(64),
    persistence: "opfs-sahpool",
    runtimePeerSeed: "cache-eviction-peer-seed",
    scopeKey: "cache-eviction",
  },
  workerConstructor: Worker,
  workerUrl: "/engine-worker.js",
});
coordinator.start();
await coordinator.execute({ method: "version" });
document.querySelector("output")?.replaceChildren("SQLite ready");
