import {
  type EngineWasmSyncStatus,
  type EngineWasmVersionInfo,
  MAX_ENGINE_WASM_REQUEST_BYTES,
} from "@tearleads/core/engine-wasm";
import type {
  CoLocatedRustEnginePushEvent,
  CoLocatedRustEngineRequest,
} from "./protocol/coLocatedRustEngineProtocol";
import { validateLifecycleOrSyncPayload } from "./protocol/coLocatedRustWorkerValidators";
import { isPlainRecord, prop } from "./protocol/payloadChecks";

/**
 * The messages the worker reads as structured values: opening, closing, and
 * deleting the database, and the sync control its effect runner takes part in.
 */
type CoLocatedRustWorkerStructuredRequest = Extract<
  CoLocatedRustEngineRequest,
  {
    readonly method:
      | "open"
      | "close"
      | "delete"
      | "syncStart"
      | "syncSetSession"
      | "syncInstallCredentials"
      | "syncNow"
      | "syncStatus"
      | "syncLogout"
      | "syncSetOnline";
  }
>;

/** One encoded `tearleads.core.v1.RpcRequest` for the engine. */
export interface CoLocatedRustRawProtoRequest {
  readonly id: number;
  readonly method: "rawProto";
  /** Transferred to the worker, which zeroes it once the engine has run. */
  readonly bytes: Uint8Array;
  /**
   * Set on the request that signs out, so that the worker drops the
   * signed-out session's work once the engine has accepted it. The worker
   * honors it only on `RemoteAuthWorkflow`.
   */
  readonly signsOut?: true;
}

/**
 * Every message the leader tab sends its engine worker. All other engine
 * calls cross as {@link CoLocatedRustRawProtoRequest} frames that the tab
 * encodes and decodes.
 */
export type CoLocatedRustWorkerRequest =
  | CoLocatedRustWorkerStructuredRequest
  | CoLocatedRustRawProtoRequest
  /** Steps sync after a local write, when sync is running. */
  | { readonly id: number; readonly method: "syncKick" };

export type CoLocatedRustWorkerResultPayload =
  | { readonly kind: "opened"; readonly version: EngineWasmVersionInfo }
  | { readonly kind: "closed" }
  | { readonly kind: "deleted" }
  | { readonly kind: "syncStatus"; readonly status: EngineWasmSyncStatus }
  /** The encoded `RpcResponse`, transferred to the tab. */
  | { readonly kind: "rawProto"; readonly bytes: Uint8Array }
  | { readonly kind: "syncKicked" };

export type CoLocatedRustWorkerResponse =
  | {
      readonly id: number;
      readonly ok: true;
      readonly payload: CoLocatedRustWorkerResultPayload;
    }
  | {
      readonly id: number;
      readonly ok: false;
      readonly error: string;
      /**
       * Set when the command failed due to a WebAssembly trap
       * (`EngineWasmTrappedError`) so the leader rejects this caller with the
       * trap message (not `EngineLostError`) and atomically triggers worker
       * failure/crash handling before the caller's continuation runs.
       */
      readonly trapped?: true;
    };

/**
 * The worker's first message: its script runs and it listens. It comes before
 * anything of the engine is loaded, and nothing is sent to a worker before it.
 */
export interface CoLocatedRustWorkerStarted {
  readonly event: "workerStarted";
}

export type CoLocatedRustWorkerMessage =
  | CoLocatedRustWorkerResponse
  | CoLocatedRustWorkerStarted
  | CoLocatedRustEnginePushEvent;

/** Minimal Dedicated Worker surface for the co-located Rust engine worker. */
export interface CoLocatedRustDedicatedWorker {
  postMessage(
    message: CoLocatedRustWorkerRequest,
    transfer?: Transferable[],
  ): void;
  addEventListener(
    type: "message",
    listener: (event: MessageEvent<unknown>) => void,
  ): void;
  addEventListener(type: "error", listener: (event: Event) => void): void;
  removeEventListener(
    type: "message",
    listener: (event: MessageEvent<unknown>) => void,
  ): void;
  removeEventListener(type: "error", listener: (event: Event) => void): void;
  terminate(): void;
}

/** What to report of an error that was thrown, or that a worker reported. */
export function describeBrokenWorker(error: unknown): string {
  if (error instanceof Event) {
    const message: unknown = Reflect.get(error, "message");
    return typeof message === "string" && message.length > 0
      ? message
      : "Co-located Rust engine worker crashed.";
  }
  return error instanceof Error && error.message.length > 0
    ? error.message
    : String(error);
}

/** What to transfer so that `bytes` moves to the other thread, if it can. */
export function transferableBuffer(
  bytes: Uint8Array | undefined,
): Transferable[] {
  return bytes !== undefined &&
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
    ? [bytes.buffer]
    : [];
}

/**
 * Zeroes a frame this thread still holds. A frame that was transferred to the
 * other thread is detached here: it holds no bytes, and `fill` throws on it.
 */
export function zeroFrame(bytes: Uint8Array | null | undefined): void {
  if (bytes && bytes.byteLength > 0) {
    bytes.fill(0);
  }
}

function hasValidWorkerPayload(
  data: Record<string, unknown>,
  method: string,
): boolean | undefined {
  if (method === "syncKick") {
    return true;
  }
  if (method === "rawProto") {
    const bytes = prop(data, "bytes");
    const signsOut = prop(data, "signsOut");
    return (
      bytes instanceof Uint8Array &&
      // Shared memory could change between the worker's check of the method
      // and the engine's read of it.
      bytes.buffer instanceof ArrayBuffer &&
      bytes.byteLength > 0 &&
      bytes.byteLength <= MAX_ENGINE_WASM_REQUEST_BYTES &&
      (signsOut === undefined || signsOut === true)
    );
  }
  return validateLifecycleOrSyncPayload(data, method);
}

function readRequestIdAndMethod(
  data: unknown,
): { readonly id: number; readonly method: string } | null {
  if (!isPlainRecord(data)) {
    return null;
  }
  const id = prop(data, "id");
  const method = prop(data, "method");
  return typeof id === "number" &&
    Number.isFinite(id) &&
    typeof method === "string"
    ? { id, method }
    : null;
}

export function isCoLocatedRustWorkerRequest(
  data: unknown,
): data is CoLocatedRustWorkerRequest {
  const head = readRequestIdAndMethod(data);
  return (
    head !== null &&
    isPlainRecord(data) &&
    hasValidWorkerPayload(data, head.method) === true
  );
}

/**
 * Returns the `id` of a message that carries one, so the worker can answer a
 * message it refuses instead of leaving the caller waiting.
 */
export function extractMalformedWorkerRequestId(data: unknown): number | null {
  return readRequestIdAndMethod(data)?.id ?? null;
}

export function isCoLocatedRustWorkerStarted(
  data: unknown,
): data is CoLocatedRustWorkerStarted {
  return isPlainRecord(data) && prop(data, "event") === "workerStarted";
}

export function isCoLocatedRustWorkerResponse(
  data: unknown,
): data is CoLocatedRustWorkerResponse {
  if (!isPlainRecord(data)) {
    return false;
  }
  const id = prop(data, "id");
  const ok = prop(data, "ok");
  if (typeof id !== "number" || typeof ok !== "boolean") {
    return false;
  }
  if (ok) {
    return isPlainRecord(prop(data, "payload"));
  }
  const trapped = prop(data, "trapped");
  return (
    typeof prop(data, "error") === "string" &&
    (trapped === undefined || trapped === true)
  );
}
