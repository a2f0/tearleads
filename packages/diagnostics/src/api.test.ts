import { expect, test } from "bun:test";
import { formatSafeApiError } from "./api";

test("formats recognized driver codes and HTTP statuses without leaking thrown text", () => {
  const secret = "postgres://user:SUPER_SECRET_PASSWORD@db.internal:5432/app";
  const pgTimeout = Object.assign(new Error(`failed connecting to ${secret}`), {
    code: "PG_CONNECT_TIMEOUT",
  });
  const wrapped = new Error(`query failed on ${secret}`, { cause: pgTimeout });
  const formatted = formatSafeApiError(wrapped, "billing.trial-expiry");
  expect(formatted).toBe(
    "API free-trial expiry failed: database connection timed out (PG_CONNECT_TIMEOUT)",
  );
  expect(formatted).not.toContain(secret);

  const httpFailure = Object.assign(new Error(`Stripe refused ${secret}`), {
    status: 429,
  });
  expect(formatSafeApiError(httpFailure, "billing.seat-sync")).toBe(
    "API Stripe seat synchronization failed [HTTP 429]",
  );
});

test("omits raw text for unknown errors, non-Error values, and hostile getters", () => {
  const secret = "sk_live_SUPER_SECRET_STRIPE_KEY_12345";
  expect(
    formatSafeApiError(new Error(`boom ${secret}`), "billing.seat-sync"),
  ).toBe("API Stripe seat synchronization failed");
  expect(formatSafeApiError(`raw string ${secret}`, "billing.seat-sync")).toBe(
    "API Stripe seat synchronization failed",
  );
  expect(formatSafeApiError({ message: secret })).toBe("API operation failed");

  let getterRan = false;
  const hostile = new Error(secret);
  Object.defineProperty(hostile, "code", {
    get() {
      getterRan = true;
      return "PG_CONNECT_TIMEOUT";
    },
  });
  expect(formatSafeApiError(hostile, "billing.trial-expiry")).toBe(
    "API free-trial expiry failed",
  );
  expect(getterRan).toBe(false);
});
