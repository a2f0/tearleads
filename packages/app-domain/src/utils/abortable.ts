const DEFAULT_ABORT_MESSAGE = "Operation was aborted.";

export function createAbortError(
  message = DEFAULT_ABORT_MESSAGE,
): DOMException {
  return new DOMException(message, "AbortError");
}

export function throwIfAborted(
  signal: AbortSignal | undefined,
  message = DEFAULT_ABORT_MESSAGE,
): void {
  if (signal?.aborted) {
    throw createAbortError(message);
  }
}

/** Browser- and Bun-safe abortable delay (replaces `Bun.sleep`). */
export function sleepWithAbort(
  ms: number,
  signal?: AbortSignal | undefined,
  message = DEFAULT_ABORT_MESSAGE,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(message));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(message));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
