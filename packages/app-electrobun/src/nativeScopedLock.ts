/**
 * Shared error base for Electrobun main-process native bridge managers
 * (keystore, keyring manifests) carrying an HTTP status code for the loopback
 * bridge handler.
 */
export class NativeBridgeStatusError<Code extends string> extends Error {
  readonly code: Code;
  readonly status: number;

  constructor(name: string, code: Code, message: string, status: number) {
    super(message);
    this.name = name;
    this.code = code;
    this.status = status;
  }
}

/**
 * Per-key FIFO async lock with an exclusive `wipe` barrier so concurrent
 * operations on the same key serialize cleanly while full-storage wipes drain
 * all in-flight operations before removing files or OS keychain entries.
 */
export class ScopedWipeLock {
  private readonly locksByKey = new Map<string, Promise<void>>();
  private activeWipe: Promise<void> | null = null;

  async withKey<T>(key: string, fn: () => Promise<T>): Promise<T> {
    while (this.activeWipe) {
      await this.activeWipe;
    }
    const previous = this.locksByKey.get(key) ?? Promise.resolve();
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const chain = previous.then(() => gate);
    this.locksByKey.set(key, chain);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.locksByKey.get(key) === chain) {
        this.locksByKey.delete(key);
      }
    }
  }

  async withWipe<T>(fn: () => Promise<T>): Promise<T> {
    while (this.activeWipe) {
      await this.activeWipe;
    }
    const { promise: wipeGate, resolve: finishWipe } =
      Promise.withResolvers<void>();
    this.activeWipe = wipeGate;
    try {
      await Promise.allSettled([...this.locksByKey.values()]);
      return await fn();
    } finally {
      this.activeWipe = null;
      finishWipe();
    }
  }
}
