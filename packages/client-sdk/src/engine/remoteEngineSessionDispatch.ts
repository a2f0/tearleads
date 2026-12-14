import type { AsyncEngineHost } from "@tearleads/core/engine-wasm";
import {
  buildIndexBackfillParams,
  shouldKickSyncAfterSessionEdit,
  shouldKickSyncAfterSessionOpen,
} from "../sqlite/engine-worker/coLocatedRustEngineExtraDispatch";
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
  try {
    const status = await engine.syncStep();
    if (!isClosed?.()) {
      syncRunner.applyStatus(status);
    }
  } catch (error: unknown) {
    if (!isClosed?.()) {
      syncRunner.reportError(error);
    }
  }
}

export async function dispatchAsyncSessionCommand(
  engine: AsyncEngineHost,
  command: AsyncSessionBackfillCommand,
  syncRunner?: CoLocatedRustSyncEffectRunner,
  isClosed?: () => boolean,
): Promise<EngineClientCommandResult> {
  switch (command.method) {
    case "openDocumentSession": {
      const snapshot = await engine.openDocumentSession(command.params);
      if (shouldKickSyncAfterSessionOpen(command.params, snapshot)) {
        await kickActiveAsyncSyncAfterWrite(engine, syncRunner, isClosed);
      }
      return {
        kind: "documentSessionSnapshot",
        snapshot,
      };
    }
    case "applyDocumentSessionEdit": {
      const snapshot = await engine.applyDocumentSessionEdit(command.params);
      if (shouldKickSyncAfterSessionEdit(command.params, snapshot)) {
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
        result: await engine.runIndexBackfillBatch(
          buildIndexBackfillParams(command),
        ),
      };
  }
}
