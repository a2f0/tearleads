import { expect, test } from "bun:test";
import { birthCertificateClientProjection } from "./birthCertificateClientProjection";

test("birthCertificateClientProjection requires the normalized issue_date column", () => {
  expect(birthCertificateClientProjection.tables).toHaveLength(1);
  expect(birthCertificateClientProjection.tables[0]?.requiredColumns).toEqual([
    "issue_date",
  ]);
});
