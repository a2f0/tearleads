// Citation keys (manifest hashes, KEK level digests, directory state hashes)
// whose held rows a refused read is dropping: no read cites them meanwhile, so
// none can be rebuilt from the bytes being dropped. Each eviction also advances
// a generation, so a citation load that started before it never returns the
// rows it read: they may already be gone.
const suppressedCitations = new Map<string, number>();
const evictedInGeneration = new Map<string, number>();
let evictionGeneration = 0;
// Loads in flight; once none overlap, the eviction log has nothing to guard.
let citationLoadsInFlight = 0;

// Bounded FIFO set of directory state hashes suppressed after a projection
// refusal. Directories live in verified policy bundles rather than the manifest
// bundle cache, so we suppress citing them until a subsequent verification
// succeeds (or older entries age out at the cap), ensuring subsequent reads
// fetch inline payloads without unbounded growth or permanent pinning.
const suppressedDirectoryHashes = new Set<string>();
const MAX_SUPPRESSED_DIRECTORY_CITATIONS = 64;

export function beginCitationLoad(): number {
  const loadGeneration = evictionGeneration;
  citationLoadsInFlight += 1;
  return loadGeneration;
}

export function endCitationLoad(): void {
  citationLoadsInFlight -= 1;
  if (citationLoadsInFlight === 0) evictedInGeneration.clear();
}

/** Keeps these held citation keys out of citations until the release runs. */
export function suppressHeldCitations(
  citationKeys: readonly string[],
): () => void {
  evictionGeneration += 1;
  for (const key of citationKeys) {
    suppressedCitations.set(key, (suppressedCitations.get(key) ?? 0) + 1);
    evictedInGeneration.set(key, evictionGeneration);
  }
  return () => {
    // The drop is complete: a load that started before now may hold the
    // dropped bytes, so it is newer than none of them.
    evictionGeneration += 1;
    for (const key of citationKeys) {
      evictedInGeneration.set(key, evictionGeneration);
      const count = (suppressedCitations.get(key) ?? 1) - 1;
      if (count > 0) suppressedCitations.set(key, count);
      else suppressedCitations.delete(key);
    }
  };
}

/**
 * Temporarily stops citing held directory payloads for `stateHashes` so the
 * next read fetches them inline; bounded FIFO and cleared when verified again.
 */
export function suppressHeldDirectoryCitations(
  stateHashes: readonly string[],
): void {
  if (stateHashes.length === 0) return;
  evictionGeneration += 1;
  for (const hash of stateHashes) {
    suppressedDirectoryHashes.delete(hash);
    suppressedDirectoryHashes.add(hash);
    evictedInGeneration.set(hash, evictionGeneration);
    if (suppressedDirectoryHashes.size > MAX_SUPPRESSED_DIRECTORY_CITATIONS) {
      const [oldest] = suppressedDirectoryHashes;
      if (oldest !== undefined) suppressedDirectoryHashes.delete(oldest);
    }
  }
}

/** Re-enables directory citations once a projection carrying them verifies. */
export function releaseHeldDirectoryCitations(
  stateHashes: readonly string[],
): void {
  for (const hash of stateHashes) {
    suppressedDirectoryHashes.delete(hash);
  }
}

export function citableKey(key: string, loadGeneration: number): boolean {
  return (
    !suppressedCitations.has(key) &&
    !suppressedDirectoryHashes.has(key) &&
    (evictedInGeneration.get(key) ?? 0) <= loadGeneration
  );
}
