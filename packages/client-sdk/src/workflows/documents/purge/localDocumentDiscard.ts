import {
  type DocumentProjectorRegistryInput,
  resolveDocumentProjectorRegistry,
} from "../../../data/documents/documentKinds";
import type {
  DocumentPlacementCleanup,
  DocumentsPersistence,
} from "../../../data/persistence/documents/documentsPersistence";
import {
  deleteStoredLocalDocumentCopyIfEligible,
  type LocalDocumentDiscardMode,
} from "../../../data/persistence/documents/internal/localDocumentDiscardPersistence";
import type { ClientSQLiteTransactionScope } from "../../../data/sqlite/sqlitePersistenceRuntime";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import { ensureDocumentClientProjectionTables } from "../persistence";

export type { LocalDocumentDiscardMode };

export async function deleteLocalDocumentCopyIfEligible(input: {
  readonly canStartDurableMutation?: (() => boolean) | undefined;
  readonly deleteDocumentPlacements: DocumentPlacementCleanup;
  readonly documentProjectors: DocumentProjectorRegistryInput;
  readonly execSql: ExecSql;
  readonly hasActiveDocumentLinks?:
    | ((
        tx: ClientSQLiteTransactionScope,
        documentId: string,
      ) => Promise<boolean>)
    | undefined;
  readonly localId: string;
  readonly mode: LocalDocumentDiscardMode;
  readonly onDeletedInMutation?: (() => void) | undefined;
  readonly persistence: DocumentsPersistence;
}): Promise<boolean> {
  const documentProjectors = resolveDocumentProjectorRegistry(
    input.documentProjectors,
  );
  await input.persistence.ensureSchema(input.execSql);
  await ensureDocumentClientProjectionTables({
    documentProjectors,
    execSql: input.execSql,
  });
  return deleteStoredLocalDocumentCopyIfEligible({
    canStartDurableMutation: input.canStartDurableMutation,
    deleteClientProjection: (transactionExecSql, documentKind) =>
      documentProjectors.deleteStoredDocumentClientProjection({
        documentKind,
        execSql: transactionExecSql,
        localId: input.localId,
      }),
    deleteDocumentPlacements: input.deleteDocumentPlacements,
    execSql: input.execSql,
    hasActiveDocumentLinks: input.hasActiveDocumentLinks,
    localId: input.localId,
    mode: input.mode,
    onDeletedInMutation: input.onDeletedInMutation,
  });
}
