import { expect, test } from "bun:test";
import {
  ensureSqlTables,
  LOCAL_SCHEMA_MIGRATIONS_TABLE,
  migrateLocalSchema,
} from "@tearleads/client-sdk/sqlite";
import { createTestExecSql } from "@tearleads/test-utils";
import { birthCertificateClientProjection } from "./birthCertificateClientProjection";

test("birthCertificateClientProjection saves and deletes rows using issue_date", async () => {
  const { close, execSql } = await createTestExecSql(
    "birth-certificate-client-projection",
  );
  try {
    expect(birthCertificateClientProjection.tables).toHaveLength(1);
    expect(birthCertificateClientProjection.tables[0]?.requiredColumns).toEqual(
      ["issue_date"],
    );
    await ensureSqlTables(execSql, birthCertificateClientProjection.tables);
    await birthCertificateClientProjection.save({
      containerId: "root-1",
      documentId: "doc-1",
      documentKind: "birth_certificate",
      execSql,
      localId: "bc-1",
      structuredFields: {
        certificateNumber: "BC-42",
        dateOfBirth: "1991-03-14",
        fullName: "Maya Reyes",
        issueDate: "1991-03-20",
        issuingAuthority: "Aurelia Civil Registry",
        parentNames: "Rosa Reyes",
        placeOfBirth: "Aurelia",
      },
      text: "",
      title: "Birth Certificate Maya Reyes",
      updatedAt: "2026-11-30T00:00:00.000Z",
    });

    expect(
      await execSql(
        "SELECT local_id, full_name, issue_date FROM birth_certificate_projection",
      ),
    ).toEqual([
      { full_name: "Maya Reyes", issue_date: "1991-03-20", local_id: "bc-1" },
    ]);

    await birthCertificateClientProjection.delete?.({
      documentKind: "birth_certificate",
      execSql,
      localId: "bc-1",
    });
    expect(
      await execSql("SELECT local_id FROM birth_certificate_projection"),
    ).toEqual([]);
  } finally {
    close();
  }
});

test("ensureSqlTables upgrades a legacy date_issued table via step 20 and rejects an unmigrated one", async () => {
  const { close, execSql } = await createTestExecSql(
    "birth-certificate-client-projection-legacy",
  );
  try {
    await execSql(`
      CREATE TABLE "birth_certificate_projection" (
        "local_id" text PRIMARY KEY NOT NULL,
        "document_id" text,
        "container_id" text,
        "certificate_number" text DEFAULT '' NOT NULL,
        "full_name" text DEFAULT '' NOT NULL,
        "date_of_birth" text DEFAULT '' NOT NULL,
        "place_of_birth" text DEFAULT '' NOT NULL,
        "parent_names" text DEFAULT '' NOT NULL,
        "issuing_authority" text DEFAULT '' NOT NULL,
        "date_issued" text DEFAULT '' NOT NULL,
        "updated_at" text NOT NULL
      )
    `);
    await execSql(
      `INSERT INTO birth_certificate_projection (local_id, full_name, date_issued, updated_at)
       VALUES ('bc-legacy', 'Maya Reyes', '1991-03-20', '2026-11-30T00:00:00.000Z')`,
    );

    await ensureSqlTables(execSql, birthCertificateClientProjection.tables);
    expect(
      await execSql(
        "SELECT local_id, issue_date FROM birth_certificate_projection",
      ),
    ).toEqual([{ issue_date: "1991-03-20", local_id: "bc-legacy" }]);

    // If a database claims step 20 already ran without `issue_date`, ensure rejects it.
    const { close: closeStale, execSql: staleExecSql } =
      await createTestExecSql("birth-certificate-client-projection-unmigrated");
    try {
      await migrateLocalSchema(staleExecSql);
      await staleExecSql(
        `CREATE TABLE "birth_certificate_projection" ("local_id" text PRIMARY KEY NOT NULL, "date_issued" text NOT NULL)`,
      );
      const latestVersionRows = await staleExecSql(
        `SELECT MAX(version) AS max_version FROM ${LOCAL_SCHEMA_MIGRATIONS_TABLE}`,
      );
      const { max_version: maxVersion } = latestVersionRows[0] ?? {};
      expect(Number(maxVersion)).toBeGreaterThanOrEqual(20);
      await expect(
        ensureSqlTables(staleExecSql, birthCertificateClientProjection.tables),
      ).rejects.toThrow(/reset/iu);
    } finally {
      closeStale();
    }
  } finally {
    close();
  }
});
