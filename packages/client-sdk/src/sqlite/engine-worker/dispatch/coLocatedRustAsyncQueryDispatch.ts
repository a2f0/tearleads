import type { CoLocatedRustEngineMutationCommand } from "../protocol/coLocatedRustEngineMutationProtocol";
import { isMutationEngineCommand } from "../protocol/coLocatedRustEngineMutationValidators";
import type { CoLocatedRustEngineResultPayload as EngineClientCommandResult } from "../protocol/coLocatedRustEngineProtocol";
import type { CoLocatedRustEngineQueryCommand } from "../protocol/coLocatedRustEngineQueryProtocol";
import type {
  DispatchEngineHost,
  EngineDispatchSync,
} from "./coLocatedRustDispatchSync";
import { dispatchAsyncMutationEngineShared } from "./coLocatedRustEngineMutationDispatch";
import { dispatchAsyncQueryOrSyncExtraShared } from "./coLocatedRustEngineQueryDispatch";

export function dispatchAsyncQueryOrSyncCommand(
  engine: DispatchEngineHost,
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
