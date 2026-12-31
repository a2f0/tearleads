import {
  EngineWasmTrappedError,
  type EngineWasmWorkerSyncMethods,
  readRpcResponseSyncStatus,
} from "@tearleads/core/engine-wasm";
import {
  type CoLocatedRustRawRpcRule,
  coLocatedRustRawRpcRule,
  readCanonicalRpcRequestMethod,
} from "../coLocatedRustRawRpcPolicy";
import type { CoLocatedRustSyncEffectRunner } from "../coLocatedRustSyncRunner";
import {
  type CoLocatedRustRawProtoRequest,
  zeroFrame,
} from "../coLocatedRustWorkerProtocol";
import { dropSignedOutWork } from "../dispatch/coLocatedRustAsyncSyncDispatch";
import { isPlainRecord, prop } from "./coLocatedRustWorkerValidators";

/** `seedLocalContinuity` for `.../EngineRemoteWorkflowService/SeedLocalContinuity`. */
function commandNameOfRpcMethod(method: string): string {
  const name = method.slice(method.lastIndexOf("/") + 1);
  return `${name.charAt(0).toLowerCase()}${name.slice(1)}`;
}

/**
 * Decides, from the method a frame names, whether the engine may run it.
 * Returns the rule to follow once it has, and throws for a frame the worker
 * refuses.
 */
export function admitRawProtoFrame(
  bytes: Uint8Array,
  allowLocalSeeding: boolean,
): CoLocatedRustRawRpcRule {
  const method = readCanonicalRpcRequestMethod(bytes);
  if (method === null) {
    throw new Error(
      "Co-located Rust engine worker accepts one RpcRequest method and payload per frame.",
    );
  }
  const rule = coLocatedRustRawRpcRule(method);
  if (rule.kind === "refuse") {
    throw new Error(
      `Engine method '${method}' belongs to the engine worker and is not accepted as a forwarded frame.`,
    );
  }
  if (rule.kind === "localSeed" && !allowLocalSeeding) {
    throw new Error(
      `Local seeding command '${commandNameOfRpcMethod(method)}' is disabled on this engine transport; opt in via allowLocalSeeding: true.`,
    );
  }
  return rule;
}

/**
 * Has the sync runner carry out the effects of the status a forwarded call
 * answered with, when its rule says the answer holds one. An answer that
 * cannot be applied is zeroed before the error leaves.
 */
export function applyRawProtoAnswer(
  rule: CoLocatedRustRawRpcRule,
  request: CoLocatedRustRawProtoRequest,
  answer: Uint8Array,
  syncRunner: CoLocatedRustSyncEffectRunner,
): void {
  if (rule.kind !== "applyStatus") {
    return;
  }
  try {
    const status = readRpcResponseSyncStatus(answer, rule.statusField);
    if (status === null) {
      return;
    }
    if (request.signsOut === true && rule.maySignOut === true) {
      dropSignedOutWork(syncRunner);
    }
    syncRunner.applyStatus(status);
  } catch (error: unknown) {
    zeroFrame(answer);
    throw error;
  }
}

/**
 * Steps sync after a local write, when sync is running. A failed step is
 * reported to the runner, except an engine trap, which the caller must see
 * to tear the engine down.
 */
export function kickWorkerSync(
  engine: Pick<EngineWasmWorkerSyncMethods, "syncStep">,
  syncRunner: CoLocatedRustSyncEffectRunner,
): void {
  if (!syncRunner.isSyncActive()) {
    return;
  }
  try {
    syncRunner.applyStatus(engine.syncStep());
  } catch (error: unknown) {
    if (error instanceof EngineWasmTrappedError) {
      throw error;
    }
    syncRunner.reportError(error);
  }
}

/** Zeroes the frame of a message the worker refused before running it. */
export function wipeRefusedFrame(data: unknown): void {
  const bytes = isPlainRecord(data) ? prop(data, "bytes") : undefined;
  if (bytes instanceof Uint8Array) {
    zeroFrame(bytes);
  }
}
