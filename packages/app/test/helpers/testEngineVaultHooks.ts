// Shared between nativeTestEngineVault.ts (records, registers) and happydom.ts
// (asserts after each test, cleans up after each file).
//
// This module must stay dependency-free: happydom.ts is the test preload, so
// anything it reaches transitively is evaluated before every test file, and
// the vault module loads the client SDK and the native library.
const misuses: string[] = [];
let cleanUp: (() => void) | null = null;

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

/** Registered by the vault module once a test file has loaded it. */
export function setTestEngineVaultCleanup(run: () => void): void {
  cleanUp = run;
}

/** Closes every vault engine and deletes every vault file still left. */
export function cleanUpTestEngineVaults(): void {
  cleanUp?.();
}
