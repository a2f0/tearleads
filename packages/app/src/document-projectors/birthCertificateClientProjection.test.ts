import { expect, test } from "bun:test";
import { ensureSqlTables } from "@tearleads/client-sdk/sqlite";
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
