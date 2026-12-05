import { expect, test } from "bun:test";
import { createSecretRedactor, REDACTED_VALUE, secretForms } from "./redaction";

test("redacts URL secrets without trailing slashes and URL passwords separately", () => {
  const redact = createSecretRedactor([
    " https://hc-ping.com/0d1f7f9e-uuid/ ",
    "postgres://maintenance:p%40ss-w0rd-long@db.internal:5432/app?sslmode=require",
  ]);
  expect(redact("POST https://hc-ping.com/0d1f7f9e-uuid/start failed")).toBe(
    `POST ${REDACTED_VALUE}/start failed`,
  );
  expect(
    redact(
      "connect postgres://maintenance:p%40ss-w0rd-long@db.internal:5432/app failed for p@ss-w0rd-long",
    ),
  ).toBe(`connect ${REDACTED_VALUE} failed for ${REDACTED_VALUE}`);
});

test("redacts JSON-escaped and URI-encoded forms without failing on malformed escapes", () => {
  const secret = 'pa"ss\\word/long';
  const malformedUrl = "postgres://maintenance:bad%zz-password@db.internal/app";
  const redact = createSecretRedactor([secret, malformedUrl]);
  expect(redact(JSON.stringify({ secret }))).toBe(
    `{"secret":"${REDACTED_VALUE}"}`,
  );
  expect(redact(`token=${encodeURIComponent(secret)}`)).toBe(
    `token=${REDACTED_VALUE}`,
  );
  expect(redact("login bad%zz-password refused")).toBe(
    `login ${REDACTED_VALUE} refused`,
  );
});

test("replaces overlapping secrets longest-first and ignores short values", () => {
  const short = "short";
  const inner = "secret-inner-token";
  const outer = `prefix-${inner}-suffix`;
  const redact = createSecretRedactor([short, inner, outer, undefined, "   "]);
  expect(redact(`seen ${outer} and ${inner} and ${short}`)).toBe(
    `seen ${REDACTED_VALUE} and ${REDACTED_VALUE} and ${short}`,
  );
  expect(secretForms(short)).toEqual([]);
  expect(secretForms(undefined)).toEqual([]);
});
