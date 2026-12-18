// Shared between the test engine helpers (record, register) and happydom.ts
// (asserts after each test, cleans up after each file).
//
// This module must stay dependency-free: happydom.ts is the test preload, so
// anything it reaches transitively is evaluated before every test file, and
// the vault module loads the client SDK and the native library.
const misuses: string[] = [];
const cleanups = new Set<() => void>();

/**
 * Opening a vault the native engine cannot open throws, but the app treats a
 * failed engine open as a state it reports, so a test that never looks at that
 * vault again would still pass, on an engine that never opened. Recording the
 * refusal lets the preload fail that test.
 */
export function recordTestEngineVaultMisuse(message: string): void {
  misuses.push(message);
}

export function takeTestEngineVaultMisuses(): string[] {
  return misuses.splice(0, misuses.length);
}

/** Each helper that holds vaults, files or databases registers how to drop them. */
export function registerTestEngineVaultCleanup(run: () => void): void {
  cleanups.add(run);
}

/** Runs every cleanup even when one throws, then rethrows the first failure. */
export function runEveryCleanup(runs: Iterable<() => void>): void {
  const failures: unknown[] = [];
  for (const run of runs) {
    try {
      run();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw failures[0];
  }
}

/** Closes every test engine and deletes every vault file still left. */
export function cleanUpTestEngineVaults(): void {
  runEveryCleanup(cleanups);
}
