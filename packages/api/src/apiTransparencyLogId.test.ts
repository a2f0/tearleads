import { expect, test } from "bun:test";
import { readApiTransparencyLogId } from "./apiTransparencyLogId";

test.each([
  [{}, null],
  [{ TRANSPARENCY_ACTIVE_LOG_ID: "" }, null],
  [{ TRANSPARENCY_ACTIVE_LOG_ID: "   \t\n " }, null],
  [
    { TRANSPARENCY_ACTIVE_LOG_ID: "transparency.tearleads.com/v1/prod" },
    "transparency.tearleads.com/v1/prod",
  ],
  [
    {
      TRANSPARENCY_ACTIVE_LOG_ID: "  transparency.tearleads.com/v1/staging/r2 ",
    },
    "transparency.tearleads.com/v1/staging/r2",
  ],
] as const)("readApiTransparencyLogId resolves %j -> %j", (env, expected) => {
  expect(readApiTransparencyLogId(env)).toBe(expected);
});

test.each([
  "https://transparency.tearleads.com/v1/prod",
  "/transparency.tearleads.com/v1/prod",
  "transparency.tearleads.com/v1/prod/",
  "transparency.tearleads.com/v1//prod",
  "transparency.tearleads.com/../prod",
  "transparency.tearleads.com/v1+prod",
  "transparency.tearleads.com/v1 prod",
])("readApiTransparencyLogId rejects malformed origin %s", (invalid) => {
  expect(() =>
    readApiTransparencyLogId({ TRANSPARENCY_ACTIVE_LOG_ID: invalid }),
  ).toThrow("must be a valid C2SP transparency log origin");
});
