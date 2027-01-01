import { TearleadsCoreError } from "@tearleads/core";
import {
  type AsyncEngineHost,
  createAsyncEngineHost,
} from "@tearleads/core/engine-wasm";
import {
  type CoLocatedRustWorkerRequest,
  type CoLocatedRustWorkerResultPayload,
  isCoLocatedRustWorkerResponse,
  zeroFrame,
} from "./coLocatedRustWorkerProtocol";
import {
  dispatchAsyncForwardedEngineCommand,
  isSyncControlCommand,
} from "./dispatch/coLocatedRustAsyncDispatch";
import type { EngineDispatchSync } from "./dispatch/coLocatedRustDispatchSync";
import { EngineLostError } from "./engineLostError";
import type { CoLocatedRustEngineCommand } from "./protocol/coLocatedRustCommandTypes";
import type { CoLocatedRustEngineResultPayload } from "./protocol/coLocatedRustEngineProtocol";
import { describeWorkerError } from "./protocol/coLocatedRustWorkerResponses";
import type { WithoutRequestId } from "./protocol/engineMessageTypes";
import { isBulkRustCommand } from "./rustCommandTimeout";

/** A worker request before the client numbers it. */
export type CoLocatedRustWorkerRequestBody =
  WithoutRequestId<CoLocatedRustWorkerRequest>;

/** The worker did not answer one request in time. */
export class CoLocatedRustWorkerRequestTimeout extends Error {
  constructor(
    method: string,
    readonly timeoutMs: number,
  ) {
    super(timeoutMessage(method, timeoutMs));
    this.name = "CoLocatedRustWorkerRequestTimeout";
  }
}

function timeoutMessage(method: string, timeoutMs: number): string {
  return `Co-located Rust engine command "${method}" timed out after ${timeoutMs}ms.`;
}

/** Zeroes an encoded `RpcResponse` that no caller is left to decode. */
export function wipeRawProtoResponse(data: unknown): void {
  if (
    isCoLocatedRustWorkerResponse(data) &&
    data.ok &&
    data.payload.kind === "rawProto" &&
    data.payload.bytes instanceof Uint8Array
  ) {
    zeroFrame(data.payload.bytes);
  }
}

export interface CoLocatedRustWorkerCommandRunner {
  run(
    command: CoLocatedRustEngineCommand,
    onTrapped?: (error: string) => void,
  ): Promise<CoLocatedRustEngineResultPayload>;
}

/**
 * Runs engine commands against one engine worker from the tab that owns it.
 *
 * Sync control goes to the worker as it is, because the worker's effect
 * runner takes part in it. Every other command is encoded here into
 * `RpcRequest` frames, which the worker hands to the engine untouched, and
 * the `RpcResponse` frames are decoded here. `callCoreRpcAsync` zeroes each
 * frame once the call settles; a frame that was transferred to the worker is
 * no longer in this thread at all.
 */
export function createCoLocatedRustWorkerCommandRunner(options: {
  readonly send: (
    request: CoLocatedRustWorkerRequestBody,
    /** The frame carries a bulk command, which may take longer. */
    isBulk?: boolean,
    onTrapped?: (error: string) => void,
  ) => Promise<CoLocatedRustWorkerResultPayload>;
  /** The seed the worker was opened with, stamped into encoded writes. */
  readonly runtimePeerSeed: string | undefined;
}): CoLocatedRustWorkerCommandRunner {
  const forwardingHost = (
    kind?: "bulk" | "signOut",
    onTrapped?: (error: string) => void,
  ): AsyncEngineHost =>
    createAsyncEngineHost(
      {
        async dispatch(requestBytes) {
          const payload = await options.send(
            kind === "signOut"
              ? { bytes: requestBytes, method: "rawProto", signsOut: true }
              : { bytes: requestBytes, method: "rawProto" },
            kind === "bulk",
            onTrapped,
          );
          if (payload.kind !== "rawProto") {
            throw new Error(
              "Co-located Rust engine worker answered a frame with no frame.",
            );
          }
          return payload.bytes;
        },
      },
      options.runtimePeerSeed,
    );
  const engine = forwardingHost();
  const bulkEngine = forwardingHost("bulk");
  const signOutEngine = forwardingHost("signOut");
  // The worker applies the status of a forwarded call to its own runner, and
  // drops signed-out work when the frame is marked, so only the kick is left.
  const sync: EngineDispatchSync = {
    applyStatus() {},
    dropSignedOutWork() {},
    kickAfterWrite() {
      // The worker reads messages in order, so the kick runs before any later
      // command without the caller waiting for its answer.
      void options.send({ method: "syncKick" }).catch(() => undefined);
      return Promise.resolve();
    },
  };
  const selectCommandEngine = (
    kind: "bulk" | "signOut" | undefined,
    onTrapped?: (error: string) => void,
  ): AsyncEngineHost => {
    if (onTrapped) return forwardingHost(kind, onTrapped);
    if (kind === "signOut") return signOutEngine;
    if (kind === "bulk") return bulkEngine;
    return engine;
  };
  const runCommand = async (
    command: CoLocatedRustEngineCommand,
    onTrapped?: (error: string) => void,
  ): Promise<CoLocatedRustEngineResultPayload> => {
    if (isSyncControlCommand(command)) {
      const payload = await options.send(command, false, onTrapped);
      if (payload.kind !== "syncStatus") {
        throw new Error(
          "Co-located Rust engine worker answered sync control with no status.",
        );
      }
      return payload;
    }
    const signsOut =
      command.method === "remoteAuthWorkflow" &&
      command.input.operation === "logout";
    const kind = signsOut
      ? "signOut"
      : isBulkRustCommand(command)
        ? "bulk"
        : undefined;
    return dispatchAsyncForwardedEngineCommand(
      selectCommandEngine(kind, onTrapped),
      command,
      sync,
    );
  };
  return {
    async run(command, onTrapped) {
      try {
        return await runCommand(command, onTrapped);
      } catch (error: unknown) {
        if (error instanceof CoLocatedRustWorkerRequestTimeout) {
          throw new EngineLostError(
            timeoutMessage(command.method, error.timeoutMs),
          );
        }
        // An engine error crosses the worker boundary as its code and message,
        // keeping the typed core error on `cause` for local classifiers.
        throw error instanceof TearleadsCoreError
          ? new Error(describeWorkerError(error), { cause: error })
          : error;
      }
    },
  };
}
