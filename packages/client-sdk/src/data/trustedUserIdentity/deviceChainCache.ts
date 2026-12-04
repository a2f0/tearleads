import type { UserDeviceChainProgress } from "@tearleads/crypto";

/** Upper bound on verified chains held simultaneously in memory (LRU evicted). */
const DEFAULT_MAX_CACHED_CHAINS = 256;
/** Upper bound on negative-cached unknown state hashes per chain head version. */
const MAX_NEGATIVE_HASHES_PER_CHAIN = 64;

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
 * with a head-version-keyed negative cache for unknown `stateHash` citations.
 * Evicting a chain drops its in-memory progress and negative entries; durable
 * rollback protection stays in `UserDeviceChainCheckpointStore`.
 */
export function createUserDeviceChainMemoryCache(
  maxCachedChains = DEFAULT_MAX_CACHED_CHAINS,
): UserDeviceChainMemoryCache {
  const cap = Math.max(1, maxCachedChains);
  const chains = new Map<string, UserDeviceChainProgress>();
  const negativeHashes = new Map<
    string,
    { readonly headVersion: number; readonly hashes: Set<string> }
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
      return (
        entry !== undefined &&
        entry.headVersion === headVersion &&
        entry.hashes.has(stateHash)
      );
    },
    recordNegativeHash(key, headVersion, stateHash) {
      let entry = negativeHashes.get(key);
      if (!entry || entry.headVersion !== headVersion) {
        entry = { headVersion, hashes: new Set() };
        negativeHashes.set(key, entry);
      }
      if (entry.hashes.has(stateHash)) return;
      if (entry.hashes.size >= MAX_NEGATIVE_HASHES_PER_CHAIN) {
        const oldest = entry.hashes.values().next().value;
        if (oldest !== undefined) entry.hashes.delete(oldest);
      }
      entry.hashes.add(stateHash);
    },
  };
}
