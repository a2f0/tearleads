import type { EngineDomainMethods } from "@tearleads/core/engine-wasm";
import type { CoLocatedRustEngineCommand as EngineClientCommand } from "../protocol/coLocatedRustCommandTypes";
import type { CoLocatedRustEngineResultPayload as EngineClientCommandResult } from "../protocol/coLocatedRustEngineProtocol";
import type {
  DispatchEngineHost,
  EngineDispatchSync,
} from "./coLocatedRustDispatchSync";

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

function buildIndexBackfillParams(request: {
  readonly batchLimit?: number | undefined;
  readonly readOnly?: boolean | undefined;
  readonly afterDocumentLocalId?: string | undefined;
}): NonNullable<Parameters<EngineDomainMethods["runIndexBackfillBatch"]>[0]> {
  return {
    ...(request.batchLimit !== undefined
      ? { batchLimit: request.batchLimit }
      : {}),
    ...(request.readOnly !== undefined ? { readOnly: request.readOnly } : {}),
    ...(request.afterDocumentLocalId !== undefined
      ? { afterDocumentLocalId: request.afterDocumentLocalId }
      : {}),
  };
}

export async function dispatchAsyncSessionCommand(
  engine: DispatchEngineHost,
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
