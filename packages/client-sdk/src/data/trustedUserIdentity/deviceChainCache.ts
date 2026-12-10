import type {
  UserDeviceChainProgress,
  UserDeviceStateCheckpoint,
} from "@tearleads/crypto";

/** Upper bound on verified chains held simultaneously in memory (LRU evicted). */
const DEFAULT_MAX_CACHED_CHAINS = 256;
/** Upper bound on negative-cached unknown state hashes per chain head version. */
const MAX_NEGATIVE_HASHES_PER_CHAIN = 64;
/** Bounded TTL for negative-cached unknown stateHash misses so a lagging server view recovers. */
const DEFAULT_NEGATIVE_HASH_TTL_MS = 30_000;

export interface CachedUserDeviceChainEntry {
  readonly persistedScope: unknown;
  readonly progress: UserDeviceChainProgress;
}

export interface UserDeviceChainMemoryCache {
  get(key: string): UserDeviceChainProgress | null;
  getEntry(key: string): CachedUserDeviceChainEntry | null;
  isHitForRequest(input: {
    readonly currentScopeToken?: (() => unknown) | undefined;
    readonly entry: CachedUserDeviceChainEntry | null;
    readonly key: string;
    readonly stateHash?: string | undefined;
  }): boolean;
  set(
    key: string,
    progress: UserDeviceChainProgress,
    persistedScope?: unknown,
  ): void;
  recordNegativeHash(key: string, headVersion: number, stateHash: string): void;
}

interface NegativeHashBucket {
  readonly expiresByHash: Map<string, number>;
  readonly headVersion: number;
}

function isNegativeHashActive(
  bucket: NegativeHashBucket | undefined,
  headVersion: number,
  stateHash: string,
  nowMs: number,
): boolean {
  if (!bucket || bucket.headVersion !== headVersion) return false;
  const expiresAt = bucket.expiresByHash.get(stateHash);
  if (expiresAt === undefined) return false;
  if (nowMs >= expiresAt) {
    bucket.expiresByHash.delete(stateHash);
    return false;
  }
  return true;
}

/**
 * Bounded LRU cache for verified `UserDeviceChainProgress` entries together
 * with a head-version-keyed, TTL-bounded negative cache for unknown
 * `stateHash` citations. Evicting a chain drops its in-memory progress and
 * negative entries; durable rollback protection stays in
 * `UserDeviceChainCheckpointStore`.
 */
export function createUserDeviceChainMemoryCache(options?: {
  readonly maxCachedChains?: number | undefined;
  readonly negativeTtlMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}): UserDeviceChainMemoryCache {
  const cap = Math.max(
    1,
    options?.maxCachedChains ?? DEFAULT_MAX_CACHED_CHAINS,
  );
  const ttlMs = Math.max(
    0,
    options?.negativeTtlMs ?? DEFAULT_NEGATIVE_HASH_TTL_MS,
  );
  const now = options?.now ?? Date.now;
  const chains = new Map<string, CachedUserDeviceChainEntry>();
  const negativeHashes = new Map<string, NegativeHashBucket>();

  const getEntry = (key: string): CachedUserDeviceChainEntry | null => {
    const held = chains.get(key);
    if (!held) return null;
    chains.delete(key);
    chains.set(key, held);
    return held;
  };

  return {
    get(key) {
      return getEntry(key)?.progress ?? null;
    },
    getEntry,
    isHitForRequest(input) {
      if (!input.entry) return false;
      if (input.currentScopeToken) {
        const liveScope = input.currentScopeToken();
        if (liveScope === null || input.entry.persistedScope !== liveScope) {
          return false;
        }
      }
      return (
        !input.stateHash ||
        input.entry.progress.stateHashes.includes(input.stateHash) ||
        isNegativeHashActive(
          negativeHashes.get(input.key),
          input.entry.progress.head.version,
          input.stateHash,
          now(),
        )
      );
    },
    set(key, progress, persistedScope = null) {
      // Same-version equivocation is refused upstream in mergeConsistentChainProgress,
      // so clearing negative entries only when head.version advances is safe.
      const existingNeg = negativeHashes.get(key);
      if (existingNeg && existingNeg.headVersion !== progress.head.version) {
        negativeHashes.delete(key);
      }
      chains.delete(key);
      chains.set(key, { persistedScope, progress });
      while (chains.size > cap) {
        const oldest = chains.keys().next().value;
        if (oldest === undefined) break;
        chains.delete(oldest);
        negativeHashes.delete(oldest);
      }
    },
    recordNegativeHash(key, headVersion, stateHash) {
      if (ttlMs === 0) return;
      let entry = negativeHashes.get(key);
      if (!entry || entry.headVersion !== headVersion) {
        entry = { expiresByHash: new Map(), headVersion };
        negativeHashes.set(key, entry);
      }
      entry.expiresByHash.delete(stateHash);
      while (entry.expiresByHash.size >= MAX_NEGATIVE_HASHES_PER_CHAIN) {
        const oldest = entry.expiresByHash.keys().next().value;
        if (oldest === undefined) break;
        entry.expiresByHash.delete(oldest);
      }
      entry.expiresByHash.set(stateHash, now() + ttlMs);
    },
  };
}

/**
 * Returns true when in-memory progress already satisfies a non-refresh request
 * and is at least as fresh as any persisted checkpoint, allowing checkpoint
 * persistence without an extra network fetch.
 */
export function heldProgressSatisfiesRequest(input: {
  readonly checkpoint: UserDeviceStateCheckpoint | null;
  readonly held: UserDeviceChainProgress | null;
  readonly refresh: boolean;
  readonly requestedStateHash?: string | undefined;
}): boolean {
  if (input.refresh || !input.held) return false;
  if (input.checkpoint && input.held.head.version < input.checkpoint.version) {
    return false;
  }
  return (
    !input.requestedStateHash ||
    input.held.stateHashes.includes(input.requestedStateHash)
  );
}

/**
 * Updates the in-memory LRU cache and records any missing cited `stateHash`
 * in the TTL-bounded negative cache.
 */
export function cacheVerifiedChain(input: {
  readonly cache: UserDeviceChainMemoryCache;
  readonly key: string;
  readonly merged: UserDeviceChainProgress;
  readonly persistedScope: unknown;
  readonly requestedStateHash?: string | undefined;
}): UserDeviceChainProgress {
  input.cache.set(input.key, input.merged, input.persistedScope);
  if (
    input.requestedStateHash &&
    !input.merged.stateHashes.includes(input.requestedStateHash)
  ) {
    input.cache.recordNegativeHash(
      input.key,
      input.merged.head.version,
      input.requestedStateHash,
    );
  }
  return input.merged;
}

/**
 * Serializes reads of one user's chain so concurrent callers extend what the
 * previous read verified rather than verifying competing histories in parallel.
 */
export function enqueueChainRead<T>(
  reads: Map<string, Promise<unknown>>,
  key: string,
  work: () => Promise<T>,
): Promise<T> {
  const read = (reads.get(key) ?? Promise.resolve())
    .catch(() => undefined)
    .then(work);
  reads.set(key, read);
  const forget = () => {
    if (reads.get(key) === read) reads.delete(key);
  };
  read.then(forget, forget);
  return read;
}

/**
 * Which chains each caller operation has read over the network. The token is
 * the operation's own object, so its record is dropped with the operation and
 * a later operation, or a retry under a new token, reads the server again.
 */
export function createOperationChainReads(): {
  has(operation: object | undefined, key: string): boolean;
  note(operation: object | undefined, key: string): void;
} {
  const readKeys = new WeakMap<object, Set<string>>();
  return {
    has: (operation, key) =>
      operation !== undefined && readKeys.get(operation)?.has(key) === true,
    note(operation, key) {
      if (!operation) return;
      const keys = readKeys.get(operation) ?? new Set<string>();
      keys.add(key);
      readKeys.set(operation, keys);
    },
  };
}
