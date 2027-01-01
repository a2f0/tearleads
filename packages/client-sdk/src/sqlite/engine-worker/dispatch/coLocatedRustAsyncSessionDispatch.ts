import type { EngineDomainMethods } from "@tearleads/core/engine-wasm";
import type { SessionCommand } from "../protocol/coLocatedRustEngineExtraProtocol";
import type { CoLocatedRustEngineResultPayload as EngineClientCommandResult } from "../protocol/coLocatedRustEngineProtocol";
import type {
  DispatchEngineHost,
  EngineDispatchSync,
} from "./coLocatedRustDispatchSync";
import { answer, pickDefined } from "./commandAnswers";

export function shouldKickSyncAfterSessionEdit(
  params: Parameters<EngineDomainMethods["applyDocumentSessionEdit"]>[0],
  snapshot: ReturnType<EngineDomainMethods["applyDocumentSessionEdit"]>,
): boolean {
  const isDeferred =
    "edit" in params &&
    (params.commitMode === "deferRemoteSync" ||
      params.commitMode === "stageOnly");
  const isFlushAction =
    "action" in params &&
    (params.action === "flush" ||
      params.action === "settleDeferredInitialUpdate");
  return (
    !snapshot.overtaken &&
    (snapshot.persisted === true ||
      snapshot.documentId === null ||
      isFlushAction) &&
    !isDeferred
  );
}

export function shouldKickSyncAfterSessionOpen(
  params: Parameters<EngineDomainMethods["openDocumentSession"]>[0],
  snapshot: ReturnType<EngineDomainMethods["openDocumentSession"]>,
): boolean {
  if (params.deferInitialUpdate === true) {
    // Nothing is sent yet, but the engine has planned when the document goes
    // out without its file, and only a step lets the host set its timer.
    return snapshot.deferInitialUpdate;
  }
  return (
    snapshot.queuedUpdateId !== null && snapshot.queuedUpdateId !== undefined
  );
}

export async function dispatchAsyncSessionCommand(
  engine: DispatchEngineHost,
  command: SessionCommand,
  sync: EngineDispatchSync,
): Promise<EngineClientCommandResult> {
  switch (command.method) {
    case "openDocumentSession": {
      const snapshot = await engine.openDocumentSession(command.params);
      if (shouldKickSyncAfterSessionOpen(command.params, snapshot)) {
        await sync.kickAfterWrite();
      }
      return { kind: "documentSessionSnapshot", snapshot };
    }
    case "applyDocumentSessionEdit": {
      const snapshot = await engine.applyDocumentSessionEdit(command.params);
      if (shouldKickSyncAfterSessionEdit(command.params, snapshot)) {
        await sync.kickAfterWrite();
      }
      return { kind: "documentSessionSnapshot", snapshot };
    }
    case "closeDocumentSession":
      return answer(
        "documentSessionClosed",
        await engine.closeDocumentSession(
          command.localId,
          command.discardUnsaved !== undefined
            ? { discardUnsaved: command.discardUnsaved }
            : undefined,
        ),
      );
    case "inspectDocumentHistory":
      return answer(
        "documentHistoryInspected",
        await engine.inspectDocumentHistory(command.params),
      );
    case "runIndexBackfillBatch":
      return answer(
        "indexBackfillBatch",
        await engine.runIndexBackfillBatch(
          pickDefined(
            command,
            "batchLimit",
            "readOnly",
            "afterDocumentLocalId",
          ),
        ),
      );
  }
}
