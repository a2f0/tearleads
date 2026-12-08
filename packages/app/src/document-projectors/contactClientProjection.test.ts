import { expect, test } from "bun:test";
import { contactClientProjection } from "@tearleads/app-domain/document-projectors/contactClientProjection";
import {
  ensureLocalSchemaMigrated,
  ensureSqlTables,
} from "@tearleads/client-sdk/sqlite";
import { createTestExecSql } from "@tearleads/test-utils";
import { loadProjectedContacts } from "../stores/contacts/contactProjection";

test("contactClientProjection saves birthday and loadProjectedContacts reads it", async () => {
  const { close, execSql } = await createTestExecSql(
    "contact-client-projection-birthday",
  );
  try {
    expect(contactClientProjection.tables).toHaveLength(1);
    expect(contactClientProjection.tables[0]?.requiredColumns).toEqual([
      "birthday",
    ]);
    await ensureSqlTables(execSql, contactClientProjection.tables);
    await contactClientProjection.save({
      containerId: "contacts-container",
      documentId: "doc-1",
      documentKind: "contact",
      execSql,
      localId: "contact-1",
      structuredFields: {
        birthday: "1815-12-10",
        firstName: "Ada",
        lastName: "Lovelace",
        nickname: "Countess",
      },
      text: "",
      title: "Countess",
      updatedAt: "2026-11-30T00:00:00.000Z",
    });

    const entries = await loadProjectedContacts(execSql, "contacts-container");
    expect(entries).toEqual([
      {
        birthday: "1815-12-10",
        canWrite: true,
        encapsulationPublicKey: null,
        firstName: "Ada",
        id: "contact-1",
        isSelf: false,
        lastName: "Lovelace",
        nickname: "Countess",
        userId: null,
      },
    ]);
  } finally {
    close();
  }
});

test("ensureSqlTables rejects an obsolete contact_projection lacking birthday", async () => {
  const { close, execSql } = await createTestExecSql(
    "contact-client-projection-obsolete",
  );
  try {
    await ensureLocalSchemaMigrated(execSql);
    await execSql(`
      CREATE TABLE "contact_projection" (
        "local_id" text PRIMARY KEY NOT NULL,
        "document_id" text,
        "container_id" text,
        "first_name" text DEFAULT '' NOT NULL,
        "last_name" text DEFAULT '' NOT NULL,
        "nickname" text DEFAULT '' NOT NULL,
        "user_id" text,
        "encapsulation_public_key" text,
        "is_self" integer DEFAULT 0 NOT NULL,
        "updated_at" text NOT NULL
      )
    `);

    await expect(
      ensureSqlTables(execSql, contactClientProjection.tables),
    ).rejects.toThrow(
      "Local database schema for contact_projection is obsolete; reset the local database before continuing",
    );
  } finally {
    close();
  }
});
