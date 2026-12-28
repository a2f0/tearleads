import type {
  EngineHttpMetricEvent,
  EngineSliceId,
  EngineTransportPushHandlers,
  EngineWasmSyncStatus,
} from "./engineClientTypes";

export const ORG_POLICY_HISTORY_PROGRESS_KEY = "org-policy-history";

export function describeEngineError(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return String(error);
}

export function invokeListenerSafely(listener: () => void): void {
  try {
    listener();
  } catch {
    // Subscriber errors must never disrupt sibling listeners or transport flow.
  }
}

export function emitTo<T>(
  listeners: ReadonlySet<(value: T) => void>,
  value: T,
): void {
  for (const listener of Array.from(listeners)) {
    invokeListenerSafely(() => listener(value));
  }
}

export interface EngineClientEventHub {
  readonly engineRestart: Set<() => void>;
  readonly httpMetric: Set<(event: EngineHttpMetricEvent) => void>;
  readonly paymentRequired: Set<(organizationId: string) => void>;
  readonly policyHistoryUpdated: Set<() => void>;
  readonly slicesInvalidated: Set<
    (slices: ReadonlyArray<EngineSliceId>) => void
  >;
  readonly syncError: Set<(message: string) => void>;
  readonly syncStatus: Set<(status: EngineWasmSyncStatus) => void>;
  readonly syncTrace: Set<(message: string) => void>;
  clear(): void;
}

export function createEngineClientEventHub(): EngineClientEventHub {
  const engineRestart = new Set<() => void>();
  const httpMetric = new Set<(event: EngineHttpMetricEvent) => void>();
  const paymentRequired = new Set<(organizationId: string) => void>();
  const policyHistoryUpdated = new Set<() => void>();
  const slicesInvalidated = new Set<
    (slices: ReadonlyArray<EngineSliceId>) => void
  >();
  const syncError = new Set<(message: string) => void>();
  const syncStatus = new Set<(status: EngineWasmSyncStatus) => void>();
  const syncTrace = new Set<(message: string) => void>();
  return {
    clear() {
      engineRestart.clear();
      httpMetric.clear();
      paymentRequired.clear();
      policyHistoryUpdated.clear();
      slicesInvalidated.clear();
      syncError.clear();
      syncStatus.clear();
      syncTrace.clear();
    },
    engineRestart,
    httpMetric,
    paymentRequired,
    policyHistoryUpdated,
    slicesInvalidated,
    syncError,
    syncStatus,
    syncTrace,
  };
}

export function createEngineClientTransportPushHandlers(
  events: EngineClientEventHub,
  allSlices: ReadonlyArray<EngineSliceId>,
  onInvalidation: (sliceKeys: ReadonlyArray<string>) => void,
): EngineTransportPushHandlers {
  return {
    onEngineRestart: () => {
      // Views are read again: what the old engine announced last may be lost.
      onInvalidation([...allSlices, ORG_POLICY_HISTORY_PROGRESS_KEY]);
      emitTo(events.engineRestart, undefined);
    },
    onHttpMetric: (event) => emitTo(events.httpMetric, event),
    onInvalidateSlices: onInvalidation,
    onPaymentRequired: (organizationId) =>
      emitTo(events.paymentRequired, organizationId),
    onSyncError: (message) => emitTo(events.syncError, message),
    onSyncStatus: (status) => emitTo(events.syncStatus, status),
    onSyncTrace: (message) => emitTo(events.syncTrace, message),
  };
}
