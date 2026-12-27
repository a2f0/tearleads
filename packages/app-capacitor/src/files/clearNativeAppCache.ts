/**
 * Clears any sealed background sync profile and scheduled background tasks,
 * wipes native engine storage (SQLite + disk blobs), removes staged native
 * files, and triggers a best-effort RevenueCat logout on a short bounded
 * deadline so an offline or wedged billing provider never blocks or fails
 * `runRequestedDeviceReset`'s storage wipe.
 *
 * `clearBackgroundSync`, `wipeNativeStorage`, and `deleteStagedFiles` run
 * independently so a partial error never leaves credentials or decrypted
 * staged copies behind.
 */
export async function clearNativeAppCache(deps: {
  readonly clearBackgroundSync?: (() => Promise<void>) | undefined;
  readonly deleteStagedFiles: () => Promise<void>;
  readonly resetPurchases: () => Promise<void>;
  readonly resetTimeoutMs?: number;
  readonly stopBackgroundAudio?: (() => Promise<void>) | undefined;
  readonly wipeNativeStorage?: () => Promise<void>;
}): Promise<void> {
  const failures: unknown[] = [];
  if (deps.stopBackgroundAudio) {
    try {
      await deps.stopBackgroundAudio();
    } catch {
      // Stopping audio is best-effort during device reset; staged cache wipe still runs.
    }
  }
  if (deps.clearBackgroundSync) {
    try {
      await deps.clearBackgroundSync();
    } catch (error) {
      failures.push(error);
    }
  }
  if (deps.wipeNativeStorage) {
    try {
      await deps.wipeNativeStorage();
    } catch (error) {
      failures.push(error);
    }
  }
  try {
    await deps.deleteStagedFiles();
  } catch (error) {
    failures.push(error);
  }
  const timeoutMs = deps.resetTimeoutMs ?? 1_500;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const reset = Promise.resolve()
      .then(() => deps.resetPurchases())
      .catch(() => undefined);
    const bounded = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    await Promise.race([reset, bounded]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
  if (failures.length === 1) {
    throw failures[0];
  }
  if (failures.length > 1) {
    throw new AggregateError(
      failures,
      "Failed to clear native engine storage and staged files.",
    );
  }
}
