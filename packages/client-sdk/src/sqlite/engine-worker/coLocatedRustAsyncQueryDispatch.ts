import type { AsyncEngineHost } from "@tearleads/core/engine-wasm";
import type { EngineDispatchSync } from "./coLocatedRustDispatchSync";
import { dispatchAsyncMutationEngineShared } from "./coLocatedRustEngineMutationDispatch";
import type { CoLocatedRustEngineMutationCommand } from "./coLocatedRustEngineMutationProtocol";
import { isMutationEngineCommand } from "./coLocatedRustEngineMutationValidators";
import type { CoLocatedRustEngineResultPayload as EngineClientCommandResult } from "./coLocatedRustEngineProtocol";
import { dispatchAsyncQueryOrSyncExtraShared } from "./coLocatedRustEngineQueryDispatch";
import type { CoLocatedRustEngineQueryCommand } from "./coLocatedRustEngineQueryProtocol";

export function dispatchAsyncQueryOrSyncCommand(
  engine: AsyncEngineHost,
  command: CoLocatedRustEngineQueryCommand | CoLocatedRustEngineMutationCommand,
  sync: EngineDispatchSync,
): Promise<EngineClientCommandResult> {
  if (isMutationEngineCommand(command)) {
    return dispatchAsyncMutationEngineShared(
      engine,
      command,
      () => sync.kickAfterWrite(),
      (status) => sync.applyStatus(status),
    );
  }
  return dispatchAsyncQueryOrSyncExtraShared(engine, command, (status) =>
    sync.applyStatus(status),
  );
}
