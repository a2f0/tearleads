import type { AsyncEngineHost } from "@tearleads/core/engine-wasm";
import type { CoLocatedRustSyncEffectRunner } from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import type {
  EngineClientCommand,
  EngineClientCommandResult,
} from "./engineClientTypes";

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

export async function kickActiveAsyncSyncAfterWrite(
  engine: AsyncEngineHost,
  syncRunner?: CoLocatedRustSyncEffectRunner,
  isClosed?: () => boolean,
): Promise<void> {
  if (!syncRunner?.isSyncActive() || isClosed?.()) {
    return;
  }
  const status = await engine.syncStep();
  if (!isClosed?.() && status.effects.length > 0) {
    syncRunner.applyStatus(status);
  }
}

export async function dispatchAsyncSessionCommand(
  engine: AsyncEngineHost,
  command: AsyncSessionBackfillCommand,
  syncRunner?: CoLocatedRustSyncEffectRunner,
  isClosed?: () => boolean,
): Promise<EngineClientCommandResult> {
  switch (command.method) {
    case "openDocumentSession":
      return {
        kind: "documentSessionSnapshot",
        snapshot: await engine.openDocumentSession(command.params),
      };
    case "applyDocumentSessionEdit": {
      const snapshot = await engine.applyDocumentSessionEdit(command.params);
      const isDeferred =
        "edit" in command.params &&
        command.params.commitMode === "deferRemoteSync";
      if (snapshot.persisted && snapshot.documentId !== null && !isDeferred) {
        await kickActiveAsyncSyncAfterWrite(engine, syncRunner, isClosed);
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
        result: await engine.runIndexBackfillBatch({
          ...(command.batchLimit !== undefined
            ? { batchLimit: command.batchLimit }
            : {}),
          ...(command.readOnly !== undefined
            ? { readOnly: command.readOnly }
            : {}),
          ...(command.afterDocumentLocalId !== undefined
            ? { afterDocumentLocalId: command.afterDocumentLocalId }
            : {}),
        }),
      };
  }
}
