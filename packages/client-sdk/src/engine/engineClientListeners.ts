import type {
  EngineHttpMetricEvent,
  EngineSliceId,
  EngineWasmSyncStatus,
} from "./engineClientTypes";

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
      slicesInvalidated.clear();
      syncError.clear();
      syncStatus.clear();
      syncTrace.clear();
    },
    engineRestart,
    httpMetric,
    paymentRequired,
    slicesInvalidated,
    syncError,
    syncStatus,
    syncTrace,
  };
}
