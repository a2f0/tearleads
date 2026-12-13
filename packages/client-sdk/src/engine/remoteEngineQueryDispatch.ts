import type { AsyncEngineHost } from "@tearleads/core/engine-wasm";
import { dispatchAsyncQueryOrSyncExtraShared } from "../sqlite/engine-worker/coLocatedRustEngineQueryDispatch";
import type { CoLocatedRustEngineQueryCommand } from "../sqlite/engine-worker/coLocatedRustEngineQueryProtocol";
import type { CoLocatedRustSyncEffectRunner } from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import type { EngineClientCommandResult } from "./engineClientTypes";

export function dispatchAsyncQueryOrSyncCommand(
  engine: AsyncEngineHost,
  command: CoLocatedRustEngineQueryCommand,
  syncRunner?: CoLocatedRustSyncEffectRunner,
  isClosed?: () => boolean,
): Promise<EngineClientCommandResult> {
  return dispatchAsyncQueryOrSyncExtraShared(
    engine,
    command,
    syncRunner,
    isClosed,
  );
}
