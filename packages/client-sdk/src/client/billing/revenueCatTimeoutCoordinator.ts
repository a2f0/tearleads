import {
  copyRevenueCatError,
  RevenueCatOperationTimeoutError,
  withRevenueCatOperationTimeout,
} from "./revenueCatErrors";

export class RevenueCatTimeoutCoordinator {
  private identityMutationInFlight = false;
  private identityMutationTimeoutError:
    | RevenueCatOperationTimeoutError
    | undefined;
  private pendingIdentityTimeoutError:
    | RevenueCatOperationTimeoutError
    | undefined;
  private pendingProviderTimeoutError:
    | RevenueCatOperationTimeoutError
    | undefined;
  // Each hung provider call holds its own wedge until that exact call settles
  // (otherwise the app must be restarted). Keeping a Set prevents an unrelated
  // later operation from clearing a wedge whose provider call is still stuck.
  private readonly wedgedErrors = new Set<RevenueCatOperationTimeoutError>();

  constructor(
    private readonly timeoutMs: number,
    private readonly checkoutSettlementTimeoutMs: number,
  ) {}

  private firstWedgedError(): RevenueCatOperationTimeoutError | undefined {
    return this.wedgedErrors.values().next().value;
  }

  get identityMutationActive(): boolean {
    return this.identityMutationInFlight;
  }

  get hasPendingOperation(): boolean {
    return (
      this.pendingIdentityTimeoutError !== undefined ||
      this.pendingProviderTimeoutError !== undefined
    );
  }

  rejectIfIdentityTimedOut<T>(): Promise<T> | undefined {
    const error =
      this.firstWedgedError() ??
      this.pendingIdentityTimeoutError ??
      this.pendingProviderTimeoutError;
    return error ? Promise.reject(copyRevenueCatError(error)) : undefined;
  }

  rejectIfProviderTimedOut<T>(
    requiresKnownIdentity: boolean,
  ): Promise<T> | undefined {
    const wedged = this.firstWedgedError();
    if (wedged) {
      return Promise.reject(copyRevenueCatError(wedged));
    }
    const pendingError =
      this.pendingIdentityTimeoutError ?? this.pendingProviderTimeoutError;
    return pendingError && requiresKnownIdentity
      ? Promise.reject(copyRevenueCatError(pendingError))
      : undefined;
  }

  rejectIfWedged<T>(): Promise<T> | undefined {
    const wedged = this.firstWedgedError();
    return wedged ? Promise.reject(copyRevenueCatError(wedged)) : undefined;
  }

  markWedged(error: RevenueCatOperationTimeoutError): void {
    this.wedgedErrors.add(error);
  }

  clearWedge(error: RevenueCatOperationTimeoutError): void {
    this.wedgedErrors.delete(error);
  }

  clearPendingIdentityTimeout(): void {
    this.pendingIdentityTimeoutError = undefined;
  }

  async runIdentityMutation(operation: () => Promise<void>): Promise<void> {
    this.identityMutationInFlight = true;
    const { error: lateError, timer: lateTimeout } =
      this.armLateIdentityMutationTimeout();
    try {
      await operation();
    } finally {
      if (lateTimeout !== undefined) clearTimeout(lateTimeout);
      this.identityMutationInFlight = false;
      if (lateError !== undefined) {
        this.wedgedErrors.delete(lateError);
      }
      if (this.identityMutationTimeoutError !== undefined) {
        this.wedgedErrors.delete(this.identityMutationTimeoutError);
      }
      this.identityMutationTimeoutError = undefined;
    }
  }

  withIdentityChangeTimeout<T>(
    operation: Promise<T>,
    operationName: string,
  ): Promise<T> {
    return this.withTimeout(operation, operationName, (error) => {
      this.pendingIdentityTimeoutError = error;
      if (this.identityMutationInFlight) {
        error.markRestartRequired();
        this.identityMutationTimeoutError = error;
        this.wedgedErrors.add(error);
      }
    });
  }

  withOperationTimeout<T>(
    operation: Promise<T>,
    operationName: string,
  ): Promise<T> {
    return this.withTimeout(operation, operationName);
  }

  armLateProviderTimeout(): ReturnType<typeof setTimeout> | undefined {
    const error = this.pendingProviderTimeoutError;
    if (!error || error.restartRequired) return undefined;
    return setTimeout(() => {
      if (this.pendingProviderTimeoutError !== error) return;
      error.markRestartRequired();
      this.wedgedErrors.add(error);
    }, this.timeoutMs);
  }

  withProviderTimeout<T>(
    operation: Promise<T>,
    operationName: string,
    hasStarted: () => boolean,
    onTimeout?: (error: RevenueCatOperationTimeoutError) => void,
    timeoutMs = this.timeoutMs,
  ): Promise<T> {
    let timeoutError: RevenueCatOperationTimeoutError | undefined;
    const clearWedge = () => {
      if (timeoutError === undefined) return;
      this.wedgedErrors.delete(timeoutError);
      if (this.pendingProviderTimeoutError === timeoutError) {
        this.pendingProviderTimeoutError = undefined;
      }
    };
    void operation.then(clearWedge, clearWedge);
    return this.withTimeout(
      operation,
      operationName,
      (error) => {
        timeoutError = error;
        if (hasStarted()) {
          error.markRestartRequired();
          this.wedgedErrors.add(error);
        } else {
          this.pendingProviderTimeoutError = error;
        }
        onTimeout?.(error);
      },
      timeoutMs,
    );
  }

  withCheckoutSettlementTimeout<T>(
    operation: Promise<T>,
    operationName: string,
    onTimeout?: (error: RevenueCatOperationTimeoutError) => void,
  ): Promise<T> {
    return this.withProviderTimeout(
      operation,
      `${operationName} settlement`,
      () => true,
      onTimeout,
      this.checkoutSettlementTimeoutMs,
    );
  }

  private withTimeout<T>(
    operation: Promise<T>,
    operationName: string,
    onTimeout?: (error: RevenueCatOperationTimeoutError) => void,
    timeoutMs = this.timeoutMs,
  ): Promise<T> {
    return withRevenueCatOperationTimeout({
      operation: () => operation,
      operationName,
      ...(onTimeout ? { onTimeout } : {}),
      timeoutMs,
    });
  }

  private armLateIdentityMutationTimeout(): {
    readonly error: RevenueCatOperationTimeoutError | undefined;
    readonly timer: ReturnType<typeof setTimeout> | undefined;
  } {
    const pending = this.pendingIdentityTimeoutError;
    if (!pending) return { error: undefined, timer: undefined };
    const error = pending.restartRequired
      ? new RevenueCatOperationTimeoutError(
          pending.operationName,
          this.timeoutMs,
        )
      : pending;
    const timer = setTimeout(() => {
      if (
        this.pendingIdentityTimeoutError !== pending ||
        !this.identityMutationInFlight
      ) {
        return;
      }
      error.markRestartRequired();
      this.identityMutationTimeoutError = error;
      this.wedgedErrors.add(error);
    }, this.timeoutMs);
    return { error, timer };
  }
}
