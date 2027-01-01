import { expect, test } from "bun:test";
import { z } from "zod";
import { brokenCopies } from "./brokenCopies.testUtils";
import { createSyncResponse } from "./operation/openapi/openApiTestFixtures";
import * as responses from "./response";

const schemas = Object.entries(responses).flatMap(([name, schema]) =>
  schema instanceof z.ZodType ? [[name, schema] as const] : [],
);

/** What a broken server could send in place of an answer, or of a part of it. */
const MALFORMED = [
  {},
  [],
  null,
  "",
  1,
  { entries: [null] },
  { epochs: [null] },
  { logs: [{ logId: "a" }] },
];

test.each(schemas)(
  "a malformed answer does not make %s throw",
  (_name, schema) => {
    for (const value of MALFORMED) {
      for (const answer of [value, { transparencyProof: value }]) {
        expect(() => schema.safeParse(answer)).not.toThrow();
      }
    }
  },
);

test("a document sync answer broken at any one place does not throw", () => {
  const answer = createSyncResponse();
  expect(responses.isDocumentSyncResponse(answer)).toBe(true);
  for (const broken of brokenCopies(answer)) {
    expect(() => responses.isDocumentSyncResponse(broken)).not.toThrow();
  }
  expect(responses.isDocumentSyncResponse({ ...answer, pullPage: null })).toBe(
    false,
  );
});

test("a billing status without its seats is refused", () => {
  const result = responses.OrganizationBillingResponseSchema.safeParse({});
  expect(result.success).toBe(false);
  expect(result.error?.issues.map(({ path }) => path.join("."))).toContain(
    "assignedUserIds",
  );
});
