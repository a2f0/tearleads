import type { UserDeviceChainProgress } from "@tearleads/crypto";

/** Upper bound on verified chains held simultaneously in memory (LRU evicted). */
const DEFAULT_MAX_CACHED_CHAINS = 256;
/** Upper bound on negative-cached unknown state hashes per chain head version. */
const MAX_NEGATIVE_HASHES_PER_CHAIN = 64;
/** Bounded TTL for negative-cached unknown stateHash misses so a lagging server view recovers. */
const DEFAULT_NEGATIVE_HASH_TTL_MS = 30_000;

export interface UserDeviceChainMemoryCache {
  get(key: string): UserDeviceChainProgress | null;
  set(key: string, progress: UserDeviceChainProgress): void;
  isNegativeCached(
    key: string,
    headVersion: number,
    stateHash: string,
  ): boolean;
  recordNegativeHash(key: string, headVersion: number, stateHash: string): void;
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
  const chains = new Map<string, UserDeviceChainProgress>();
  const negativeHashes = new Map<
    string,
    {
      readonly headVersion: number;
      readonly expiresByHash: Map<string, number>;
    }
  >();

  return {
    get(key) {
      const held = chains.get(key);
      if (!held) return null;
      // Refresh recency for LRU ordering.
      chains.delete(key);
      chains.set(key, held);
      return held;
    },
    set(key, progress) {
      const existingNeg = negativeHashes.get(key);
      if (existingNeg && existingNeg.headVersion !== progress.head.version) {
        negativeHashes.delete(key);
      }
      chains.delete(key);
      chains.set(key, progress);
      while (chains.size > cap) {
        const oldest = chains.keys().next().value;
        if (oldest === undefined) break;
        chains.delete(oldest);
        negativeHashes.delete(oldest);
      }
    },
    isNegativeCached(key, headVersion, stateHash) {
      const entry = negativeHashes.get(key);
      if (!entry || entry.headVersion !== headVersion) return false;
      const expiresAt = entry.expiresByHash.get(stateHash);
      if (expiresAt === undefined) return false;
      if (now() >= expiresAt) {
        entry.expiresByHash.delete(stateHash);
        return false;
      }
      return true;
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
