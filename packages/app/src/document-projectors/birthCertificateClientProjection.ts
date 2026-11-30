import type { DocumentClientProjectionDefinition } from "@tearleads/client-sdk";
import type { ExecSql } from "@tearleads/client-sdk/sqlite";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { readBirthCertificateFieldsFromRecord } from "../document-types/birth-certificate/birthCertificateDocumentDefinition";
import {
  createDocumentSqlProjection,
  readProjectionTableColumns,
} from "./createDocumentSqlProjection";

const birthCertificateProjection = sqliteTable("birth_certificate_projection", {
  localId: text("local_id").primaryKey(),
  documentId: text("document_id"),
  containerId: text("container_id"),
  certificateNumber: text("certificate_number").notNull().default(""),
  fullName: text("full_name").notNull().default(""),
  dateOfBirth: text("date_of_birth").notNull().default(""),
  placeOfBirth: text("place_of_birth").notNull().default(""),
  parentNames: text("parent_names").notNull().default(""),
  issuingAuthority: text("issuing_authority").notNull().default(""),
  issueDate: text("issue_date").notNull().default(""),
  updatedAt: text("updated_at").notNull(),
});

// Greenfield flag-day rename: pre-rename rows used `date_issued` while the
// document reader now reads only `issueDate`, so drop the obsolete derived
// table and let `ensureSqlTables` recreate it cleanly with `issue_date`.
async function migrateBirthCertificateProjection(
  execSql: ExecSql,
): Promise<void> {
  const columns = await readProjectionTableColumns(
    execSql,
    "birth_certificate_projection",
  );
  if (columns.has("date_issued") && !columns.has("issue_date")) {
    await execSql('DROP TABLE "birth_certificate_projection"');
  }
}

export const birthCertificateClientProjection: DocumentClientProjectionDefinition =
  createDocumentSqlProjection(
    birthCertificateProjection,
    (input) => {
      const fields = readBirthCertificateFieldsFromRecord(
        input.structuredFields,
      ).fields;
      return {
        localId: input.localId,
        documentId: input.documentId,
        containerId: input.containerId,
        certificateNumber: fields.certificateNumber,
        fullName: fields.fullName,
        dateOfBirth: fields.dateOfBirth,
        placeOfBirth: fields.placeOfBirth,
        parentNames: fields.parentNames,
        issuingAuthority: fields.issuingAuthority,
        issueDate: fields.issueDate,
        updatedAt: input.updatedAt,
      };
    },
    {
      migrate: migrateBirthCertificateProjection,
      requiredColumns: [birthCertificateProjection.issueDate.name],
    },
  );
