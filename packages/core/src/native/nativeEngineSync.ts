import type { Pointer } from "bun:ffi";
import {
  decodeNativeUtf8,
  type NativeLibrary,
  parseNativeErrorEnvelope,
} from "../nativeLibrary";
import {
  callNativeOutput,
  createNativeOutputSlots,
  type NativeOutputSlots,
  nativeSliceArgs,
} from "./nativeCall";

const UTF8_ENCODER = new TextEncoder();
const MAX_NATIVE_SYNC_POLL_TIMEOUT_MS = 30_000;

export interface NativeSyncDriverConfig {
  readonly apiOrigin?: string | undefined;
  readonly enabled: boolean;
  readonly httpTimeoutMs?: number | undefined;
  readonly wsConnectTimeoutMs?: number | undefined;
}

export interface NativeSyncEnableResult {
  readonly epoch: number;
  readonly ok: true;
}

type MakeNativeEngineError = (
  kind: string,
  message: string,
  sqliteMessage?: string,
) => Error;

function invokeSyncUtf8Call(input: {
  readonly fallbackMessage: string;
  readonly invoke: (outPtr: Pointer, outLen: Pointer) => number;
  readonly library: NativeLibrary;
  readonly makeError: MakeNativeEngineError;
  readonly slots: NativeOutputSlots;
}): string {
  return decodeNativeUtf8(
    callNativeOutput({
      invoke: input.invoke,
      library: input.library,
      slots: input.slots,
      toError: (bytes) => {
        const envelope = parseNativeErrorEnvelope(bytes, input.fallbackMessage);
        return input.makeError(
          envelope.kind,
          envelope.message,
          envelope.sqliteMessage,
        );
      },
    }),
  );
}

function parseEnableEpochResponse(
  raw: string,
  makeError: MakeNativeEngineError,
): NativeSyncEnableResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw makeError("invalid", "Native sync enable returned invalid JSON.");
  }
  const epoch =
    typeof parsed === "object" && parsed !== null
      ? Reflect.get(parsed, "epoch")
      : undefined;
  const ok =
    typeof parsed === "object" && parsed !== null
      ? Reflect.get(parsed, "ok")
      : undefined;
  if (
    ok !== true ||
    typeof epoch !== "number" ||
    !Number.isSafeInteger(epoch) ||
    epoch < 0
  ) {
    throw makeError(
      "invalid",
      "Native sync enable returned malformed epoch envelope.",
    );
  }
  return { epoch, ok: true };
}

export function createNativeSyncMethods(input: {
  readonly assertOpen: () => void;
  readonly handle: bigint;
  readonly hasJsGuard: boolean;
  readonly isClosed: () => boolean;
  readonly library: NativeLibrary;
  readonly makeError: MakeNativeEngineError;
  readonly slots: NativeOutputSlots;
}): {
  readonly enableNativeSync: (
    config: NativeSyncDriverConfig,
  ) => NativeSyncEnableResult;
  readonly pollEventsJson: (
    expectedEpoch: number,
    timeoutMs?: number,
  ) => string;
} {
  const pollSlots = createNativeOutputSlots();

  return {
    enableNativeSync(config) {
      input.assertOpen();
      if (input.hasJsGuard && config.enabled) {
        throw input.makeError(
          "invalid",
          "NativeSyncDriver cannot be enabled on a handle with a single-threaded JS assertWritable guard.",
        );
      }
      const payload = UTF8_ENCODER.encode(JSON.stringify(config));
      const raw = invokeSyncUtf8Call({
        fallbackMessage: "Failed to configure native sync driver.",
        invoke: (outPtr, outLen) =>
          input.library.symbols.tearleads_native_engine_enable_native_sync(
            input.handle,
            ...nativeSliceArgs(payload),
            outPtr,
            outLen,
          ),
        library: input.library,
        makeError: input.makeError,
        slots: input.slots,
      });
      return parseEnableEpochResponse(raw, input.makeError);
    },
    pollEventsJson(expectedEpoch, timeoutMs = 0) {
      if (!Number.isSafeInteger(expectedEpoch) || expectedEpoch < 0) {
        throw input.makeError(
          "invalid",
          "expectedEpoch must be a non-negative safe integer.",
        );
      }
      if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
        throw input.makeError(
          "invalid",
          "timeoutMs must be a non-negative finite number.",
        );
      }
      if (input.isClosed()) {
        return JSON.stringify({
          closed: true,
          epoch: expectedEpoch,
          events: [],
        });
      }
      const clampedTimeout = Math.min(
        MAX_NATIVE_SYNC_POLL_TIMEOUT_MS,
        Math.max(0, Math.trunc(timeoutMs)),
      );
      return invokeSyncUtf8Call({
        fallbackMessage: "Failed to poll native sync events.",
        invoke: (outPtr, outLen) =>
          input.library.symbols.tearleads_native_engine_poll_events(
            input.handle,
            BigInt(expectedEpoch),
            clampedTimeout,
            outPtr,
            outLen,
          ),
        library: input.library,
        makeError: input.makeError,
        slots: pollSlots,
      });
    },
  };
}
