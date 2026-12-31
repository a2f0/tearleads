import type {
  EngineSliceMethods,
  EngineWasmSyncStatus,
  EngineWasmWorkerSyncMethods,
} from "@tearleads/core/engine-wasm";
import type { EngineHttpMetricEvent } from "./coLocatedRustSyncHttp";

export interface CoLocatedSyncWebSocketCloseEvent {
  readonly code?: number;
  readonly wasClean?: boolean;
}

export interface CoLocatedSyncWebSocketLike {
  readonly readyState: number;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(
    type: "message",
    listener: (event: { readonly data: unknown }) => void,
  ): void;
  addEventListener(
    type: "close",
    listener: (event: CoLocatedSyncWebSocketCloseEvent) => void,
  ): void;
  addEventListener(type: "error", listener: () => void): void;
  send(data: string | Uint8Array<ArrayBuffer>): void;
  close(code?: number, reason?: string): void;
}

export interface CoLocatedSyncNetworkOptions {
  readonly fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  readonly createWebSocket?: (url: string) => CoLocatedSyncWebSocketLike;
  readonly setTimeoutImpl?: (
    callback: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  readonly clearTimeoutImpl?: (id: ReturnType<typeof setTimeout>) => void;
  readonly httpTimeoutMs?: number;
  readonly onHttpMetric?: (event: EngineHttpMetricEvent) => void;
  readonly onInvalidateSlices?: (sliceKeys: ReadonlyArray<string>) => void;
  /** The API refused a request because this organization's billing blocks sync. */
  readonly onPaymentRequired?: (organizationId: string) => void;
  readonly onSyncStatus?: (status: EngineWasmSyncStatus) => void;
  readonly onSyncError?: (error: Error) => void;
  readonly onSyncTrace?: (message: string) => void;
}

export type MaybePromise<T> = T | Promise<T>;

export type CoLocatedRustSyncEngine = {
  readonly [K in keyof EngineWasmWorkerSyncMethods]: EngineWasmWorkerSyncMethods[K] extends (
    ...args: infer A
  ) => infer R
    ? (...args: A) => MaybePromise<R>
    : EngineWasmWorkerSyncMethods[K];
} & {
  readonly listSliceRevisions?: () => MaybePromise<
    ReturnType<EngineSliceMethods["listSliceRevisions"]>
  >;
};

export interface CoLocatedRustSyncRunnerHost {
  runSerializedSyncCallback(
    fn: (
      engine: CoLocatedRustSyncEngine,
    ) => MaybePromise<EngineWasmSyncStatus | null>,
  ): Promise<void>;
}

export interface ActiveRustSyncConfigKey {
  readonly apiOrigin: string;
  readonly appKind: string;
  readonly deviceId: string;
  readonly transparencyTrustManifestJson?: string | undefined;
  readonly userId: string;
}

export const WEBSOCKET_OPEN_FAILED_TRACE =
  "WebSocket: connect failed reason=open-failed";

/**
 * Formats a content-free WebSocket close trace for operator diagnostics.
 * Never includes the close `reason` text, URL, or session credentials.
 */
export function formatWebSocketCloseTrace(
  event: CoLocatedSyncWebSocketCloseEvent | undefined,
): string {
  const code =
    typeof event?.code === "number" &&
    Number.isInteger(event.code) &&
    event.code >= 0 &&
    event.code <= 65535
      ? event.code
      : undefined;
  if (code === undefined) {
    return "WebSocket: disconnected reason=closed";
  }
  if (typeof event?.wasClean === "boolean") {
    return `WebSocket: disconnected reason=closed code=${code} clean=${event.wasClean}`;
  }
  return `WebSocket: disconnected reason=closed code=${code}`;
}
