import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import type { EngineHttpMetricEvent } from "../sync/coLocatedRustSyncHttp";
import type { CoLocatedRustEngineRequest } from "./coLocatedRustEngineProtocol";

type OmitId<T> = T extends { readonly id: number } ? Omit<T, "id"> : never;

/** An engine command: any request but opening, closing, or deleting. */
export type CoLocatedRustEngineCommand = OmitId<
  Exclude<
    CoLocatedRustEngineRequest,
    { readonly method: "open" | "close" | "delete" }
  >
>;

export interface CoLocatedRustWorkerPushHandlers {
  /**
   * Another engine serves this tab now. It knows nothing that the one before
   * held in memory: no open documents, no credentials, no sync.
   */
  readonly onEngineRestart?: () => void;
  readonly onHttpMetric?: (event: EngineHttpMetricEvent) => void;
  readonly onInvalidateSlices?: (sliceKeys: ReadonlyArray<string>) => void;
  /** The API refused a request because this organization's billing blocks sync. */
  readonly onPaymentRequired?: (organizationId: string) => void;
  readonly onSyncStatus?: (status: EngineWasmSyncStatus) => void;
  readonly onSyncError?: (message: string) => void;
  readonly onSyncTrace?: (message: string) => void;
}
