import { expect, test } from "bun:test";
import {
  getRuntimePeerSeed,
  type PeerSeedEnvironment,
  rotateRuntimePeerSeed,
} from "./crdtPeerSeed";

function memStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

type Locks = PeerSeedEnvironment["locks"];

// Grants the lock at once: this tab becomes the owner of the device's seed.
const grantingLocks: Locks = {
  request: (_name, _options, callback) => Promise.resolve(callback({})),
};
// Another tab has the lock already.
const denyingLocks: Locks = {
  request: (_name, _options, callback) => Promise.resolve(callback(null)),
};
const rejectingLocks: Locks = {
  request: () => Promise.reject(new Error("locks unavailable")),
};

function seededEnvironment(locks: Locks): PeerSeedEnvironment {
  const deviceStorage = memStorage();
  const sessionStorage = memStorage();
  deviceStorage.setItem("tearleads.docs.device-seed", "DEVICE");
  sessionStorage.setItem("tearleads.docs.session-peer-seed", "SESSION");
  return { deviceStorage, sessionStorage, locks };
}

test("concurrent runtimes keep independent seeds without growing device storage", async () => {
  const storedKeys = new Set<string>();
  const storage = memStorage();
  const environment: PeerSeedEnvironment = {
    deviceStorage: {
      getItem: storage.getItem,
      setItem(key, value) {
        storedKeys.add(key);
        storage.setItem(key, value);
      },
    },
    sessionStorage: memStorage(),
    locks: grantingLocks,
  };
  const owners = Array.from({ length: 20 }, () => ({}));
  const read = () =>
    Promise.all(
      owners.map((owner) =>
        getRuntimePeerSeed("documents", owner, environment),
      ),
    );
  const seeds = await read();
  expect(new Set(seeds).size).toBe(owners.length);
  expect([...storedKeys]).toEqual(["tearleads.documents.device-seed"]);
  expect(storage.getItem("tearleads.documents.device-seed")).toBe(
    seeds[0] ?? null,
  );
  expect(await read()).toEqual(seeds);
});

test("a reloaded tab goes on with the device's seed when its lock is free", async () => {
  const environment = seededEnvironment(grantingLocks);
  expect(await getRuntimePeerSeed("docs", {}, environment)).toBe("DEVICE");
  expect(await getRuntimePeerSeed("docs", {}, { ...environment })).toBe(
    "DEVICE",
  );
});

test.each([
  ["another tab has the device's lock", denyingLocks],
  ["the browser has no locks", null],
  ["the lock request is rejected", rejectingLocks],
])("a tab uses a seed of its own when %s", async (_reason, locks) => {
  expect(await getRuntimePeerSeed("docs", {}, seededEnvironment(locks))).toBe(
    "DEVICE:SESSION",
  );
});

test("a tab keeps the device's lock until it closes", async () => {
  let held: unknown;
  const locks: Locks = {
    request: (_name, _options, callback) => {
      held = callback({});
      return Promise.resolve();
    },
  };
  expect(await getRuntimePeerSeed("docs", {}, seededEnvironment(locks))).toBe(
    "DEVICE",
  );

  // If this promise settled, the browser would give the lock to another tab, and
  // both would write under the same number.
  let settled = false;
  void Promise.resolve(held).then(() => {
    settled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(settled).toBe(false);
});

test("a runtime asks for the lock once and keeps its seed", async () => {
  let requests = 0;
  const locks: Locks = {
    request: (_name, _options, callback) => {
      requests += 1;
      return Promise.resolve(callback({}));
    },
  };
  const environment = seededEnvironment(locks);
  const runtime = {};
  // A second request would find the lock taken and answer with another seed.
  expect(await getRuntimePeerSeed("docs", runtime, environment)).toBe("DEVICE");
  expect(await getRuntimePeerSeed("docs", runtime, environment)).toBe("DEVICE");
  expect(requests).toBe(1);
});

test("two panes of a tab have seeds and locks of their own", async () => {
  const names: string[] = [];
  const environment: PeerSeedEnvironment = {
    deviceStorage: memStorage(),
    sessionStorage: memStorage(),
    locks: {
      request: (name, _options, callback) => {
        names.push(name);
        return Promise.resolve(callback({}));
      },
    },
  };
  const left = await getRuntimePeerSeed("documents:left", {}, environment);
  const right = await getRuntimePeerSeed("documents:right", {}, environment);
  expect(left).not.toBe(right);
  expect(names).toEqual([
    "tearleads.documents:left.device-peer",
    "tearleads.documents:right.device-peer",
  ]);
});

test("without device storage a runtime keeps one seed per scope in memory", async () => {
  const runtime = {};
  const seed = await getRuntimePeerSeed("documents", runtime);
  expect(await getRuntimePeerSeed("documents", runtime)).toBe(seed);
  expect(await getRuntimePeerSeed("documents:pane-2", runtime)).not.toBe(seed);
  expect(await getRuntimePeerSeed("documents", {})).not.toBe(seed);
});

test("after a reset neither the next runtime nor the next start has the old seed", async () => {
  const environment = seededEnvironment(grantingLocks);
  expect(await getRuntimePeerSeed("docs", {}, environment)).toBe("DEVICE");

  rotateRuntimePeerSeed("docs", environment);

  const next = await getRuntimePeerSeed("docs", {}, environment);
  const nextStart = await getRuntimePeerSeed("docs", {}, { ...environment });
  for (const seed of [next, nextStart]) {
    expect(seed).not.toContain("DEVICE");
    expect(seed).not.toContain("SESSION");
  }
});

// The app opens the database again for the same runtime when the user tries again
// after an error. The database may have been deleted in between.
test("after a reset the same runtime has a new seed", async () => {
  const environment = seededEnvironment(grantingLocks);
  const runtime = {};
  expect(await getRuntimePeerSeed("docs", runtime, environment)).toBe("DEVICE");

  rotateRuntimePeerSeed("docs", environment);

  expect(await getRuntimePeerSeed("docs", runtime, environment)).not.toBe(
    "DEVICE",
  );
});
