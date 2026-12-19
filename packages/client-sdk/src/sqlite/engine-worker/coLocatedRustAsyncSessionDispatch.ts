import type { AsyncEngineHost } from "@tearleads/core/engine-wasm";
import type { CoLocatedRustEngineCommand as EngineClientCommand } from "./coLocatedRustCommandTypes";
import type { EngineDispatchSync } from "./coLocatedRustDispatchSync";
import {
  buildIndexBackfillParams,
  shouldKickSyncAfterSessionEdit,
  shouldKickSyncAfterSessionOpen,
} from "./coLocatedRustEngineExtraDispatch";
import type { CoLocatedRustEngineResultPayload as EngineClientCommandResult } from "./coLocatedRustEngineProtocol";

export type AsyncSessionBackfillCommand = Extract<
  EngineClientCommand,
  {
    readonly method:
      | "openDocumentSession"
      | "applyDocumentSessionEdit"
      | "closeDocumentSession"
      | "inspectDocumentHistory"
      | "runIndexBackfillBatch";
  }
>;

export async function dispatchAsyncSessionCommand(
  engine: AsyncEngineHost,
  command: AsyncSessionBackfillCommand,
  sync: EngineDispatchSync,
): Promise<EngineClientCommandResult> {
  switch (command.method) {
    case "openDocumentSession": {
      const snapshot = await engine.openDocumentSession(command.params);
      if (shouldKickSyncAfterSessionOpen(command.params, snapshot)) {
        await sync.kickAfterWrite();
      }
      return {
        kind: "documentSessionSnapshot",
        snapshot,
      };
    }
    case "applyDocumentSessionEdit": {
      const snapshot = await engine.applyDocumentSessionEdit(command.params);
      if (shouldKickSyncAfterSessionEdit(command.params, snapshot)) {
        await sync.kickAfterWrite();
      }
      return { kind: "documentSessionSnapshot", snapshot };
    }
    case "closeDocumentSession":
      return {
        kind: "documentSessionClosed",
        result: await engine.closeDocumentSession(
          command.localId,
          command.discardUnsaved !== undefined
            ? { discardUnsaved: command.discardUnsaved }
            : undefined,
        ),
      };
    case "inspectDocumentHistory":
      return {
        kind: "documentHistoryInspected",
        result: await engine.inspectDocumentHistory(command.params),
      };
    case "runIndexBackfillBatch":
      return {
        kind: "indexBackfillBatch",
        result: await engine.runIndexBackfillBatch(
          buildIndexBackfillParams(command),
        ),
      };
  }
}
