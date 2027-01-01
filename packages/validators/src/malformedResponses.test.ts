import { expect, test } from "bun:test";
import { z } from "zod";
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

test("a billing status without its seats is refused", () => {
  const result = responses.OrganizationBillingResponseSchema.safeParse({});
  expect(result.success).toBe(false);
  expect(result.error?.issues.map(({ path }) => path.join("."))).toContain(
    "assignedUserIds",
  );
});
