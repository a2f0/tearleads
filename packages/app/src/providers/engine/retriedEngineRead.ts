import type { EngineClient } from "@tearleads/client-sdk";

const FIRST_READ_RETRY_MS = 250;
const MAX_READ_RETRY_MS = 8_000;

/**
 * Reads from the engine until it answers: after a failure again, with a pause
 * that grows, and at once when another engine takes over. Only the newest read
 * counts, and none after `stop`.
 */
export function startRetriedEngineRead<T>(input: {
  readonly engineClient: EngineClient;
  readonly onAnswer: (answer: T) => void;
  readonly onFailure?: () => void;
  readonly read: () => Promise<T>;
}): { readonly readAgain: () => void; readonly stop: () => void } {
  let newest: object | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryDelayMs = FIRST_READ_RETRY_MS;

  const readAgain = () => {
    const request = {};
    newest = request;
    clearTimeout(retryTimer);
    void input.read().then(
      (answer) => {
        if (newest !== request) return;
        retryDelayMs = FIRST_READ_RETRY_MS;
        input.onAnswer(answer);
      },
      () => {
        if (newest !== request) return;
        retryTimer = setTimeout(readAgain, retryDelayMs);
        retryDelayMs = Math.min(retryDelayMs * 2, MAX_READ_RETRY_MS);
        input.onFailure?.();
      },
    );
  };

  readAgain();
  const unsubscribeRestart = input.engineClient.onEngineRestart?.(() => {
    retryDelayMs = FIRST_READ_RETRY_MS;
    readAgain();
  });
  return {
    readAgain,
    stop: () => {
      newest = null;
      clearTimeout(retryTimer);
      unsubscribeRestart?.();
    },
  };
}
