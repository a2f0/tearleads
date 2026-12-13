import type { AsyncEngineHost } from "@tearleads/core/engine-wasm";
import { dispatchAsyncMutationEngineShared } from "../sqlite/engine-worker/coLocatedRustEngineMutationDispatch";
import type { CoLocatedRustEngineMutationCommand } from "../sqlite/engine-worker/coLocatedRustEngineMutationProtocol";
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
  switch (command.method) {
    case "createChildContainer":
    case "ensureSystemContainer":
    case "renameContainer":
    case "setContainerIcon":
    case "moveContainer":
    case "cancelContainerMove":
    case "discardBlockedContainerCreate":
    case "deleteContainer":
    case "purgeContainer":
    case "emptyTrash":
    case "relinkDocument":
    case "restoreDocumentContent":
    case "syncRefreshRootLane":
    case "seedLocalContinuity":
    case "seedLocalSyncRefusals":
    case "seedVerifyLocal":
      return dispatchAsyncMutationEngineShared(
        engine,
        command,
        () => kickActiveAsyncSyncAfterWrite(engine, syncRunner, isClosed),
        syncRunner,
        isClosed,
      );
    default:
      return dispatchAsyncQueryOrSyncExtraShared(
        engine,
        command,
        syncRunner,
        isClosed,
      );
  }
}
