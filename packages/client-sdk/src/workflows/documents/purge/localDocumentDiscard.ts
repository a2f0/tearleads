import {
  type DocumentProjectorRegistryInput,
  resolveDocumentProjectorRegistry,
} from "../../../data/documents/documentKinds";
import type {
  DocumentPlacementCleanup,
  DocumentsPersistence,
} from "../../../data/persistence/documents/documentsPersistence";
import {
  type ActiveDocumentLinksChecker,
  deleteStoredLocalDocumentCopyIfEligible,
  type LocalDocumentDiscardMode,
  type LocalDocumentDiscardTarget,
} from "../../../data/persistence/documents/internal/localDocumentDiscardPersistence";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import { ensureDocumentClientProjectionTables } from "../persistence";

export type {
  ActiveDocumentLinksChecker,
  LocalDocumentDiscardMode,
  LocalDocumentDiscardTarget,
};

export type DeleteLocalDocumentCopyWorkflowInput =
  LocalDocumentDiscardTarget & {
    readonly canStartDurableMutation?: (() => boolean) | undefined;
    readonly deleteDocumentPlacements: DocumentPlacementCleanup;
    readonly documentProjectors: DocumentProjectorRegistryInput;
    readonly execSql: ExecSql;
    readonly localId: string;
    readonly onDeletedInMutation?: (() => void) | undefined;
    readonly persistence: DocumentsPersistence;
  };

export async function deleteLocalDocumentCopyIfEligible(
  input: DeleteLocalDocumentCopyWorkflowInput,
): Promise<boolean> {
  const documentProjectors = resolveDocumentProjectorRegistry(
    input.documentProjectors,
  );
  await input.persistence.ensureSchema(input.execSql);
  await ensureDocumentClientProjectionTables({
    documentProjectors,
    execSql: input.execSql,
  });
  const shared = {
    canStartDurableMutation: input.canStartDurableMutation,
    deleteClientProjection: (
      transactionExecSql: ExecSql,
      documentKind: string,
    ) =>
      documentProjectors.deleteStoredDocumentClientProjection({
        documentKind,
        execSql: transactionExecSql,
        localId: input.localId,
      }),
    deleteDocumentPlacements: input.deleteDocumentPlacements,
    execSql: input.execSql,
    localId: input.localId,
    onDeletedInMutation: input.onDeletedInMutation,
  };
  return deleteStoredLocalDocumentCopyIfEligible(
    input.mode === "orphaned"
      ? {
          ...shared,
          hasActiveDocumentLinks: input.hasActiveDocumentLinks,
          mode: "orphaned",
        }
      : { ...shared, mode: "local-only" },
  );
}
