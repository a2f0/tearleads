import { base64ToBytes } from "@tearleads/encoding";
import { importUpdates } from "@tearleads/loro";
import {
  discardRetainedContainerMetadata,
  listRecoveryFolderMoveIds,
  listRetainedContainerMetadata,
} from "../../../data/persistence/container-contents/containerRecoveryPersistence";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import {
  createContainerMetadataDocument,
  readContainerMetadataValue,
} from "../metadata/containerMetadataDocument";

export interface RecoveryFolder {
  containerId: string;
  organizationId: string;
  name: string;
  icon: string | null;
  pendingUpdateCount: number;
  hasStructuralIntent: boolean;
  revision: string;
}

export interface RecoveryOrganizationQueryInput {
  accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
  currentOrganizationId: string | null;
}

export function createFolderRecoveryQueries(execSql: ExecSql) {
  return {
    listRecoveryFolderMoveIds(
      input: RecoveryOrganizationQueryInput,
    ): Promise<string[]> {
      return listRecoveryFolderMoveIds(
        execSql,
        input.currentOrganizationId,
        input.accessibleOrganizationIds,
      );
    },
    async listRecoveryFolders(
      input: RecoveryOrganizationQueryInput,
    ): Promise<RecoveryFolder[]> {
      const records = await listRetainedContainerMetadata(
        execSql,
        input.currentOrganizationId,
        input.accessibleOrganizationIds,
      );
      return Promise.all(
        records.map(async ({ metadataUpdates, ...record }) => {
          const doc = await createContainerMetadataDocument(record.containerId);
          try {
            if (metadataUpdates)
              importUpdates(doc, [base64ToBytes(metadataUpdates)]);
            return {
              ...record,
              ...readContainerMetadataValue(doc, "Untitled folder"),
            };
          } finally {
            doc.free();
          }
        }),
      );
    },
    discardRecoveryFolder(
      input: Pick<
        RecoveryFolder,
        "containerId" | "organizationId" | "revision"
      >,
    ): Promise<boolean> {
      return discardRetainedContainerMetadata(execSql, input);
    },
  };
}
