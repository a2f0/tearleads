import { listVersionVectorSpans } from "@tearleads/loro";
import type { SyncRemoteDocumentResult } from "../../../data/documents/shared/sync/documentSyncTypes";
import { importLiveDocumentSyncUpdates } from "../../../data/documents/shared/sync/documentSyncUpdateImport";
import type { DocumentSyncUpdateIsolationError } from "../../../data/documents/shared/sync/documentSyncUpdateIsolation";
import { DocumentRecordRepository } from "../../../data/persistence/documents/records";
import { getClientSQLitePersistenceRuntime } from "../../../data/sqlite/sqlitePersistenceRuntime";
import {
  type ExecSql,
  runSerializedSqlMutation,
} from "../../../data/sqlite/sqlSchema";
import type { SyncRefusalCode } from "../../../data/sync/syncAttention";
import type { DocumentSyncLoroWindow } from "../../documents";
import { judgeDocumentSyncImports } from "../../documents/sync/processedCursor";
import { reportDocumentSyncQuarantine } from "../../documents/sync/reportDocumentSyncQuarantine";
import type { WorkflowRuntimeUtilInput } from "../../shared/runtimeInput";
import type { ContainerMetadataState } from "./metadataTypes";
import { admitServedMetadataPage } from "./metadataWriterPeers";

export async function recordCurrentMetadataSyncFailure(input: {
  execSql: ExecSql;
  failure: {
    readonly attemptedAt: string;
    readonly code?: SyncRefusalCode | null | undefined;
    readonly message: string;
    readonly status: number | null;
  };
  isCurrent?: (() => boolean) | undefined;
  metadataScope: { appKind: string; localId: string };
}): Promise<void> {
  await runSerializedSqlMutation(input.execSql, async (lockedExecSql) => {
    await getClientSQLitePersistenceRuntime(lockedExecSql).guardedTransaction(
      async () => {
        if (input.isCurrent?.() === false) return;
        await new DocumentRecordRepository(
          lockedExecSql,
        ).recordDocumentSyncFailure(input.metadataScope, input.failure);
      },
      () => input.isCurrent?.() !== false,
    );
  });
}

/**
 * Imports a judged page into a pass's metadata copy. False, importing
 * nothing, when the page extends the writer peer over operations written here
 * that the copy lacks (`admitServedMetadataPage`): Loro would refuse to merge
 * the copy with the document that holds them. The check and the import are
 * one synchronous step.
 */
export function applyIncomingContainerMetadataUpdates(
  currentDocument: ContainerMetadataState["doc"],
  result: Pick<SyncRemoteDocumentResult, "decryptedUpdates">,
): boolean {
  const spans = result.decryptedUpdates.flatMap(listVersionVectorSpans);
  if (!admitServedMetadataPage(currentDocument, spans)) return false;
  importLiveDocumentSyncUpdates(currentDocument, result.decryptedUpdates);
  return true;
}

export function metadataIncomingUpdateIsolation(input: {
  currentDocument: ContainerMetadataState["doc"];
  documentId: string;
  execSql: ExecSql;
  isCurrent?: (() => boolean) | undefined;
  logError?: WorkflowRuntimeUtilInput["logError"] | undefined;
  /** The pass's read window, which the metadata save closes. */
  loroWindow: DocumentSyncLoroWindow;
  metadataScope: { appKind: string; localId: string };
}) {
  return {
    onIncomingUpdateIsolationFailure: async (
      failure: DocumentSyncUpdateIsolationError,
    ) => {
      await recordCurrentMetadataSyncFailure({
        ...input,
        failure: {
          attemptedAt: new Date().toISOString(),
          code: "incoming_update_quarantined",
          message: failure.message,
          status: null,
        },
      });
      if (input.isCurrent?.() === false) return;
      reportDocumentSyncQuarantine(
        input.currentDocument,
        input.logError,
        failure,
      );
    },
    validateIncomingUpdates: (
      result: Pick<SyncRemoteDocumentResult, "decryptedUpdates" | "response">,
    ) =>
      judgeDocumentSyncImports({
        currentDocument: input.currentDocument,
        documentId: input.documentId,
        execSql: input.execSql,
        isCurrent: input.isCurrent,
        logError: input.logError,
        loroWindow: input.loroWindow,
        result,
        scope: input.metadataScope,
      }),
  };
}
