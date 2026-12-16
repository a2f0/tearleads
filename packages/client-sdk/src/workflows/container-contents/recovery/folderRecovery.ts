import { base64ToBytes } from "@tearleads/encoding";
import { importUpdates } from "@tearleads/loro";
import {
  discardRetainedContainerMetadata,
  listRecoveryFolderMoveIds,
  listRetainedContainerMetadata,
} from "../../../data/persistence/container-contents/containerRecoveryPersistence";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import type {
  RecoveryFolder,
  RecoveryOrganizationQueryInput,
} from "../documentQueries/types";
import {
  createContainerMetadataDocument,
  readContainerMetadataValue,
} from "../metadata/containerMetadataDocument";

export type { RecoveryFolder, RecoveryOrganizationQueryInput };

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
