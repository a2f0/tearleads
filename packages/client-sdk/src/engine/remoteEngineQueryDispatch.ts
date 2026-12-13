import type { AsyncEngineHost } from "@tearleads/core/engine-wasm";
import { dispatchAsyncLocalQueryShared } from "../sqlite/engine-worker/coLocatedRustEngineQueryDispatch";
import type { CoLocatedRustEngineQueryCommand } from "../sqlite/engine-worker/coLocatedRustEngineQueryProtocol";
import type { CoLocatedRustSyncEffectRunner } from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import type { EngineClientCommandResult } from "./engineClientTypes";

type AsyncSyncExtraCommand = Extract<
  CoLocatedRustEngineQueryCommand,
  {
    readonly method:
      | "syncRequestDocumentSync"
      | "syncRequestAttachmentSync"
      | "syncPullDocumentPage"
      | "syncFetchPurgeProof"
      | "syncQueryContainerProjections"
      | "syncListDocumentAttachments";
  }
>;

async function runAsyncExtraSync(
  engine: AsyncEngineHost,
  command: AsyncSyncExtraCommand,
): Promise<Awaited<ReturnType<AsyncEngineHost["syncStep"]>>> {
  switch (command.method) {
    case "syncRequestDocumentSync":
      await engine.syncRequestDocumentSync(command.localId, command.documentId);
      return engine.syncStep();
    case "syncRequestAttachmentSync":
      await engine.syncRequestAttachmentSync(
        command.localId,
        command.documentId,
      );
      return engine.syncStep();
    case "syncPullDocumentPage":
      return engine.syncPullDocumentPage(command.frontier);
    case "syncFetchPurgeProof":
      return engine.syncFetchPurgeProof(
        command.documentId,
        command.checkpointManifestHash,
      );
    case "syncQueryContainerProjections":
      return engine.syncQueryContainerProjections(
        command.containerIds,
        command.includeMetadataDocument,
      );
    case "syncListDocumentAttachments":
      return engine.syncListDocumentAttachments(command.documentId);
  }
}

export async function dispatchAsyncQueryOrSyncCommand(
  engine: AsyncEngineHost,
  command: CoLocatedRustEngineQueryCommand,
  syncRunner?: CoLocatedRustSyncEffectRunner,
  isClosed?: () => boolean,
): Promise<EngineClientCommandResult> {
  switch (command.method) {
    case "syncRequestDocumentSync":
    case "syncRequestAttachmentSync":
    case "syncPullDocumentPage":
    case "syncFetchPurgeProof":
    case "syncQueryContainerProjections":
    case "syncListDocumentAttachments": {
      const status = await runAsyncExtraSync(engine, command);
      if (!isClosed?.()) {
        syncRunner?.applyStatus(status);
      }
      return { kind: "syncStatus", status };
    }
    default:
      return dispatchAsyncLocalQueryShared(engine, command);
  }
}
