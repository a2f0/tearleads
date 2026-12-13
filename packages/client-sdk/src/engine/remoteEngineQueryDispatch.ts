import type { AsyncEngineHost } from "@tearleads/core/engine-wasm";
import { dispatchAsyncMutationEngineShared } from "../sqlite/engine-worker/coLocatedRustEngineMutationDispatch";
import type { CoLocatedRustEngineMutationCommand } from "../sqlite/engine-worker/coLocatedRustEngineMutationProtocol";
import { isMutationEngineCommand } from "../sqlite/engine-worker/coLocatedRustEngineMutationValidators";
import { dispatchAsyncQueryOrSyncExtraShared } from "../sqlite/engine-worker/coLocatedRustEngineQueryDispatch";
import type { CoLocatedRustEngineQueryCommand } from "../sqlite/engine-worker/coLocatedRustEngineQueryProtocol";
import type { CoLocatedRustSyncEffectRunner } from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import type { EngineClientCommandResult } from "./engineClientTypes";
import { kickActiveAsyncSyncAfterWrite } from "./remoteEngineSessionDispatch";

export function dispatchAsyncQueryOrSyncCommand(
  engine: AsyncEngineHost,
  command: CoLocatedRustEngineQueryCommand | CoLocatedRustEngineMutationCommand,
  syncRunner?: CoLocatedRustSyncEffectRunner,
  isClosed?: () => boolean,
): Promise<EngineClientCommandResult> {
  if (isMutationEngineCommand(command)) {
    return dispatchAsyncMutationEngineShared(
      engine,
      command,
      () => kickActiveAsyncSyncAfterWrite(engine, syncRunner, isClosed),
      syncRunner,
      isClosed,
    );
  }
  return dispatchAsyncQueryOrSyncExtraShared(
    engine,
    command,
    syncRunner,
    isClosed,
  );
}
