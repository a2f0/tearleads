/**
 * Clears native engine storage (SQLite + disk blobs), removes staged native
 * files, and triggers a best-effort RevenueCat logout on a short bounded
 * deadline so an offline or wedged billing provider never blocks or fails
 * `runRequestedDeviceReset`'s storage wipe.
 */
export async function clearNativeAppCache(deps: {
  readonly deleteStagedFiles: () => Promise<void>;
  readonly resetPurchases: () => Promise<void>;
  readonly resetTimeoutMs?: number;
  readonly wipeNativeStorage?: () => Promise<void>;
}): Promise<void> {
  await deps.wipeNativeStorage?.();
  await deps.deleteStagedFiles();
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
}
