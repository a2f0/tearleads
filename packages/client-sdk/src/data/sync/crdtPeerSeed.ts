interface LockManagerLike {
  request(
    name: string,
    options: { ifAvailable: true },
    callback: (lock: unknown) => Promise<void> | void,
  ): Promise<unknown>;
}

interface PeerSeedStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface PeerSeedEnvironment {
  readonly deviceStorage: PeerSeedStorage;
  readonly sessionStorage: PeerSeedStorage;
  readonly locks: LockManagerLike | null;
}

function getLockManager(): LockManagerLike | null {
  const navigatorValue = Reflect.get(globalThis, "navigator");
  if (typeof navigatorValue !== "object" || navigatorValue === null) {
    return null;
  }
  const locks = Reflect.get(navigatorValue, "locks");
  if (typeof locks !== "object" || locks === null) {
    return null;
  }
  const request = Reflect.get(locks, "request");
  if (typeof request !== "function") {
    return null;
  }
  return {
    request(name, options, callback) {
      try {
        return Promise.resolve(
          Reflect.apply(request, locks, [name, options, callback]),
        );
      } catch (error) {
        return Promise.reject(error);
      }
    },
  };
}

let defaultEnvironment: PeerSeedEnvironment | undefined;

function defaultPeerSeedEnvironment(): PeerSeedEnvironment {
  if (!defaultEnvironment) {
    defaultEnvironment = {
      deviceStorage: window.localStorage,
      sessionStorage: window.sessionStorage,
      locks: getLockManager(),
    };
  }
  return defaultEnvironment;
}

// Per-environment, per-scope cache of the resolved seed. Repeated calls for the
// same scope in a tab MUST return the same seed: the exclusive device-peer lock
// is held by the first call for the tab's lifetime, so a fresh `ifAvailable`
// request would see it already taken and fall back to a per-tab seed, defeating
// the device-stable goal (e.g. every document shares the DOCUMENTS_APP_KIND
// scope). Keyed by environment so injected test environments stay isolated.
const seedCachesByEnvironment = new WeakMap<
  PeerSeedEnvironment,
  Map<string, Promise<string>>
>();

// Hosts without device storage (the CLI, tests) keep one memory-only seed per
// runtime and scope, so a runtime's records keep their peers while it lives.
const memoryOnlyRuntimeSeeds = new WeakMap<
  object,
  Map<string, Promise<string>>
>();

function memoryOnlyRuntimePeerSeed(
  scope: string,
  owner: object,
): Promise<string> {
  let seeds = memoryOnlyRuntimeSeeds.get(owner);
  if (!seeds) {
    seeds = new Map();
    memoryOnlyRuntimeSeeds.set(owner, seeds);
  }
  let seed = seeds.get(scope);
  if (!seed) {
    seed = Promise.resolve(crypto.randomUUID());
    seeds.set(scope, seed);
  }
  return seed;
}

const runtimeSeedsByEnvironment = new WeakMap<
  PeerSeedEnvironment,
  {
    owners: Map<string, WeakRef<object>>;
    seeds: WeakMap<object, Map<string, Promise<string>>>;
  }
>();

/** Share a seed across one runtime's documents, never concurrent runtimes. */
export function getRuntimePeerSeed(
  scope: string,
  owner: object,
  environment?: PeerSeedEnvironment,
): Promise<string> {
  let resolvedEnvironment: PeerSeedEnvironment;
  try {
    resolvedEnvironment = environment ?? defaultPeerSeedEnvironment();
  } catch {
    return memoryOnlyRuntimePeerSeed(scope, owner);
  }
  let runtimeSeeds = runtimeSeedsByEnvironment.get(resolvedEnvironment);
  if (!runtimeSeeds) {
    runtimeSeeds = { owners: new Map(), seeds: new WeakMap() };
    runtimeSeedsByEnvironment.set(resolvedEnvironment, runtimeSeeds);
  }
  let seeds = runtimeSeeds.seeds.get(owner);
  if (!seeds) {
    seeds = new Map();
    runtimeSeeds.seeds.set(owner, seeds);
  }
  const cached = seeds.get(scope);
  if (cached) return cached;
  let seed: Promise<string>;
  if (runtimeSeeds.owners.get(scope)?.deref()) {
    // A second live runtime in the same tab cannot reuse the device counters.
    // Its seed is memory-only; random storage namespaces would grow forever.
    seed = Promise.resolve(crypto.randomUUID());
  } else {
    runtimeSeeds.owners.set(scope, new WeakRef(owner));
    seed = getScopedPeerSeed(scope, resolvedEnvironment);
  }
  seeds.set(scope, seed);
  return seed;
}

/**
 * The seed of the peer one writer uses for one record: a runtime seed from
 * `getRuntimePeerSeed`, the signed-in user, and the record. The runtime seed
 * never leaves the device, so no other user can predict the peer before its
 * first commit on the record's document, and that commit is what claims it.
 * The user keeps two identities on one device apart, and the record keeps a
 * peer the server has seen on one document from naming this writer on
 * another. A `peerSalt` moves the record to a fresh peer after the server
 * refused its peer as another user's; the record keeps the salt, so every
 * later load derives the same fresh peer.
 */
export function recordPeerSeed(input: {
  readonly peerSalt?: string | undefined;
  readonly recordId: string;
  readonly runtimeSeed: string;
  readonly userId: string | null;
}): string {
  const parts = [input.runtimeSeed, input.userId ?? "", input.recordId];
  if (input.peerSalt !== undefined) parts.push(input.peerSalt);
  return JSON.stringify(parts);
}

/**
 * Resolve to the device-stable seed only while this tab holds the exclusive
 * device-peer lock for `scope`; otherwise to the per-tab seed. The exclusive
 * lock guarantees at most one tab uses the device seed at a time, so two tabs
 * never share a CRDT peer id (which would corrupt the document). The lock is
 * held for the tab's lifetime and released on unload, so the next tab can reuse
 * the stable seed — sequential reuse, never concurrent sharing.
 */
function resolveDevicePeerSeed(
  locks: LockManagerLike,
  lockName: string,
  deviceSeed: string,
  perTabSeed: string,
): Promise<string> {
  return new Promise<string>((resolve) => {
    let settled = false;
    const settle = (seed: string) => {
      if (!settled) {
        settled = true;
        resolve(seed);
      }
    };
    try {
      void locks
        .request(lockName, { ifAvailable: true }, async (lock) => {
          if (!lock) {
            // Another tab already owns the device peer for this scope.
            settle(perTabSeed);
            return;
          }
          settle(deviceSeed);
          // Hold the lock for the tab's lifetime; the browser releases it on unload.
          await new Promise<never>(() => {
            // Intentionally never settled.
          });
        })
        .catch(() => {
          settle(perTabSeed);
        });
    } catch {
      // A synchronous throw from the lock manager must not crash document init.
      settle(perTabSeed);
    }
  });
}

async function computeScopedPeerSeed(
  scope: string,
  environment: PeerSeedEnvironment,
): Promise<string> {
  const deviceSeedKey = `tearleads.${scope}.device-seed`;
  const sessionPeerSeedKey = `tearleads.${scope}.session-peer-seed`;

  let deviceSeed: string;
  let perTabSeed: string;
  try {
    const existingDeviceSeed = environment.deviceStorage.getItem(deviceSeedKey);
    deviceSeed = existingDeviceSeed ?? crypto.randomUUID();
    if (!existingDeviceSeed) {
      environment.deviceStorage.setItem(deviceSeedKey, deviceSeed);
    }

    const existingSessionSeed =
      environment.sessionStorage.getItem(sessionPeerSeedKey);
    const sessionSeed = existingSessionSeed ?? crypto.randomUUID();
    if (!existingSessionSeed) {
      environment.sessionStorage.setItem(sessionPeerSeedKey, sessionSeed);
    }
    perTabSeed = `${deviceSeed}:${sessionSeed}`;
  } catch {
    return crypto.randomUUID();
  }

  if (!environment.locks) {
    return perTabSeed;
  }
  return resolveDevicePeerSeed(
    environment.locks,
    `tearleads.${scope}.device-peer`,
    deviceSeed,
    perTabSeed,
  );
}

export function getScopedPeerSeed(
  scope: string,
  environment?: PeerSeedEnvironment,
): Promise<string> {
  let environmentValue: PeerSeedEnvironment;
  try {
    environmentValue = environment ?? defaultPeerSeedEnvironment();
  } catch {
    return Promise.resolve(crypto.randomUUID());
  }

  let cache = seedCachesByEnvironment.get(environmentValue);
  if (!cache) {
    cache = new Map<string, Promise<string>>();
    seedCachesByEnvironment.set(environmentValue, cache);
  }
  const cached = cache.get(scope);
  if (cached) {
    return cached;
  }

  const seed = computeScopedPeerSeed(scope, environmentValue);
  cache.set(scope, seed);
  return seed;
}

/**
 * Rotate the persisted device & per-tab peer seeds for `scope` and evict
 * cached seed promises. MUST be called whenever local SQLite state for `scope`
 * is wiped (logout wipe, database reset, account switch purge) so a fresh
 * database never reuses an old Loro `PeerID` from counter 0 and collides with
 * operations the server already committed under that peer.
 */
export function rotateRuntimePeerSeed(
  scope: string,
  environment?: PeerSeedEnvironment,
): void {
  let resolvedEnvironment: PeerSeedEnvironment;
  try {
    resolvedEnvironment = environment ?? defaultPeerSeedEnvironment();
  } catch {
    return;
  }
  const deviceSeedKey = `tearleads.${scope}.device-seed`;
  const sessionPeerSeedKey = `tearleads.${scope}.session-peer-seed`;
  try {
    resolvedEnvironment.deviceStorage.setItem(
      deviceSeedKey,
      crypto.randomUUID(),
    );
    resolvedEnvironment.sessionStorage.setItem(
      sessionPeerSeedKey,
      crypto.randomUUID(),
    );
  } catch {
    // Best-effort rotation when Web Storage is unavailable.
  }
  seedCachesByEnvironment.get(resolvedEnvironment)?.delete(scope);
  runtimeSeedsByEnvironment.get(resolvedEnvironment)?.owners.delete(scope);
}
