import { createEngineWasmWorkerHost } from "@tearleads/core/engine-wasm";
import type { CoLocatedRustWorkerResultPayload } from "./coLocatedRustWorkerProtocol";
import type { CreateCoLocatedRustEngineWorkerHostOptions } from "./protocol/coLocatedRustWorkerTypes";

function refuseStorage(): never {
  throw new Error("This engine call runs without a database or stored files.");
}

/**
 * Answers one frame from an engine of its own that has no database, no stored
 * files, and no session, and wipes that engine's memory afterwards. The engine
 * that holds the open database, if there is one, never sees the frame.
 */
export function answerWithoutDatabase(
  wasmModule: WebAssembly.Module,
  options: Pick<
    CreateCoLocatedRustEngineWorkerHostOptions,
    "fillRandomBytes" | "nowMs"
  >,
  request: Uint8Array,
): CoLocatedRustWorkerResultPayload {
  const engine = createEngineWasmWorkerHost({
    blobs: {
      deleteBlob: refuseStorage,
      readBlob: refuseStorage,
      writeBlob: refuseStorage,
    },
    database: { changes: refuseStorage, exec: refuseStorage },
    ...(options.fillRandomBytes !== undefined
      ? { fillRandomBytes: options.fillRandomBytes }
      : {}),
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    wasmModule,
  });
  try {
    return { bytes: engine.callRawProto(request), kind: "rawProto" };
  } finally {
    engine.dispose();
  }
}
