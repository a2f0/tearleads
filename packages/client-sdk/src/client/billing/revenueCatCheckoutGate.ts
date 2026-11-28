import {
  type RevenueCatOperationTimeoutError,
  withRevenueCatOperationTimeout,
} from "./revenueCatErrors";

interface RevenueCatCheckoutGate {
  readonly promise: Promise<void>;
  readonly release: () => void;
}

/** Owns the lifetime gates that keep identity changes behind live checkouts. */
export class RevenueCatCheckoutGateCoordinator {
  private readonly active = new Map<Promise<void>, string | undefined>();

  get hasActive(): boolean {
    return this.active.size > 0;
  }

  /**
   * Whether an active checkout targets a specific App User ID other than
   * `target`, so a same-user identity fast path cannot overtake it.
   */
  hasActiveTargetingOtherThan(target: string | null): boolean {
    for (const expectedAppUserId of this.active.values()) {
      if (expectedAppUserId !== undefined && expectedAppUserId !== target) {
        return true;
      }
    }
    return false;
  }

  afterActive<T>(operation: () => Promise<T>): Promise<T> {
    if (!this.hasActive) return operation();
    const current = Array.from(this.active.keys());
    return Promise.all(current).then(operation);
  }

  reserve(): { gate: RevenueCatCheckoutGate; ready: Promise<void> } {
    const current = Array.from(this.active.keys());
    const gate = this.create(undefined, () => {});
    return { gate, ready: Promise.all(current).then(() => undefined) };
  }

  create(
    abortSignal: AbortSignal | undefined,
    markAbandoned: () => void,
    expectedAppUserId?: string,
  ): RevenueCatCheckoutGate {
    let resolveGate = () => {};
    let released = false;
    const promise = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });
    // A store sheet is not cancellable once presented, so an abort only marks
    // the checkout abandoned; its identity gate stays held until the result.
    const onAbort = () => {
      markAbandoned();
    };
    const release = () => {
      if (released) return;
      released = true;
      abortSignal?.removeEventListener("abort", onAbort);
      this.active.delete(promise);
      resolveGate();
    };
    this.active.set(promise, expectedAppUserId);
    if (abortSignal?.aborted) {
      onAbort();
    } else {
      abortSignal?.addEventListener("abort", onAbort, { once: true });
    }
    return { promise, release };
  }

  start<T>(
    operation: () => Promise<T>,
    gate: RevenueCatCheckoutGate,
    settlement: {
      readonly onLateSettlement: (
        error: RevenueCatOperationTimeoutError,
      ) => void;
      readonly onTimeout: (error: RevenueCatOperationTimeoutError) => void;
      readonly timeoutMs: number;
    },
  ): { result: Promise<T> } {
    let timeoutError: RevenueCatOperationTimeoutError | undefined;
    const providerResult = Promise.resolve().then(operation);
    const finishProviderResult = () => {
      gate.release();
      if (timeoutError !== undefined) {
        settlement.onLateSettlement(timeoutError);
      }
    };
    void providerResult.then(finishProviderResult, finishProviderResult);
    const result = withRevenueCatOperationTimeout({
      operation: () => providerResult,
      operationName: "checkout settlement",
      onTimeout: (error) => {
        timeoutError = error;
        error.markRestartRequired();
        gate.release();
        settlement.onTimeout(error);
      },
      timeoutMs: settlement.timeoutMs,
    });
    return { result };
  }
}
