// Citation keys (manifest hashes, KEK level digests, directory state hashes)
// whose held rows a refused read is dropping: no read cites them meanwhile, so
// none can be rebuilt from the bytes being dropped. Each eviction also advances
// a generation, so a citation load that started before it never returns the
// rows it read: they may already be gone.
const suppressedCitations = new Map<string, number>();
const evictedInGeneration = new Map<string, number>();
const evictionGeneration = 0;
// Loads in flight; once none overlap, the eviction log has nothing to guard.
let citationLoadsInFlight = 0;

// Bounded FIFO set of directory state hashes suppressed after a projection
// refusal. Directories live in verified policy bundles rather than the manifest
// bundle cache, so we suppress citing them until a subsequent verification
// succeeds (or older entries age out at the cap), ensuring subsequent reads
// fetch inline payloads without unbounded growth or permanent pinning.
const suppressedDirectoryHashes = new Set<string>();

export function beginCitationLoad(): number {
  const loadGeneration = evictionGeneration;
  citationLoadsInFlight += 1;
  return loadGeneration;
}

export function endCitationLoad(): void {
  citationLoadsInFlight -= 1;
  if (citationLoadsInFlight === 0) evictedInGeneration.clear();
}

export function citableKey(key: string, loadGeneration: number): boolean {
  return (
    !suppressedCitations.has(key) &&
    !suppressedDirectoryHashes.has(key) &&
    (evictedInGeneration.get(key) ?? 0) <= loadGeneration
  );
}
