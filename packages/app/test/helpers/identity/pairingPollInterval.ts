import { spyOn } from "bun:test";

const PAIRING_POLL_INTERVAL_MS = 2_000;

/**
 * Captures only the pairing poll interval (`2_000ms`), leaving shorter timers
 * such as Testing Library's `waitFor` interval (`50ms`) untouched so they
 * cannot overwrite or stall the captured poll callback.
 */
export function capturePairingPollInterval() {
  const realSetInterval = globalThis.setInterval.bind(globalThis);
  const realClearInterval = globalThis.clearInterval.bind(globalThis);
  const pollHandle = Symbol("pairing-poll-interval") as unknown as ReturnType<
    typeof setInterval
  >;
  let scheduledPoll: (() => void) | null = null;

  const setIntervalSpy = spyOn(globalThis, "setInterval").mockImplementation(((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (delay === PAIRING_POLL_INTERVAL_MS) {
      scheduledPoll = () => callback(...args);
      return pollHandle;
    }
    return realSetInterval(callback, delay, ...args);
  }) as typeof setInterval);
  const clearIntervalSpy = spyOn(
    globalThis,
    "clearInterval",
  ).mockImplementation(((handle?: ReturnType<typeof setInterval>) => {
    if (handle === pollHandle) {
      scheduledPoll = null;
      return;
    }
    realClearInterval(handle);
  }) as typeof clearInterval);

  return {
    hasPoll: () => scheduledPoll !== null,
    poll: () => {
      scheduledPoll?.();
    },
    restore: () => {
      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
    },
  };
}
