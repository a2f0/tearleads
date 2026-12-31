import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  STRIPE_PAYLOAD_ENV as ENV,
  recordingStripeFetch,
  STRIPE_PAYLOAD_CHECKOUT as SYNC_INPUT,
  STRIPE_PAYLOAD_PRICE as VALID_PRICE,
} from "../../test/helpers/billing/stripePayloadFetch";
import { workersFetch } from "../../test/helpers/workersFetch";
import { createSyncSubscription } from "./stripeApi";
import { canonicalizeReturnUrl } from "./stripeCheckoutSession";
import { retireStaleCheckoutSessions } from "./stripeCheckoutVoid";
import { StripeApiError, stripeRequest } from "./stripeHttp";
import { getSubscriptionBinding } from "./stripeSubscriptionBinding";
import { verifyStripeSignature } from "./stripeWebhook";

test("stripeRequest wraps malformed JSON response bodies as StripeApiError(0)", async () => {
  await expect(
    stripeRequest({
      fetchImpl: workersFetch(
        async () =>
          new Response("<html>502 Bad Gateway</html>", { status: 200 }),
      ),
      method: "GET",
      operation: "json decode test",
      path: "/v1/prices/price_sync",
      secretKey: "sk_test",
    }),
  ).rejects.toMatchObject({
    name: "StripeApiError",
    status: 0,
  });
});

test("createSyncSubscription treats a $0 immediately active subscription as conflict instead of 502", async () => {
  const { fetchImpl } = recordingStripeFetch([
    { body: VALID_PRICE },
    { body: { data: [] } },
    {
      body: {
        id: "sub_credit",
        latest_invoice: { payment_intent: null },
        status: "active",
      },
    },
  ]);

  expect(
    await createSyncSubscription(SYNC_INPUT, { env: ENV, fetchImpl }),
  ).toEqual({ kind: "conflict" });
});

test("verifyStripeSignature enforces strict decimal timestamp, 64-hex v1, and header bounds", () => {
  const secret = "whsec_hardening";
  const payload = '{"id":"evt_1"}';
  const ts = 1_700_000_000;
  const sig = (rawTs: string) =>
    createHmac("sha256", secret).update(`${rawTs}.${payload}`).digest("hex");

  // Scientific notation / hex / padded / duplicate timestamps are rejected.
  expect(
    verifyStripeSignature({
      nowMs: ts * 1_000,
      payload,
      secret,
      signatureHeader: `t=1.7e9,v1=${sig("1700000000")}`,
    }),
  ).toBe(false);
  expect(
    verifyStripeSignature({
      nowMs: ts * 1_000,
      payload,
      secret,
      signatureHeader: `t=${ts},t=${ts},v1=${sig(String(ts))}`,
    }),
  ).toBe(false);
  // Trailing non-hex characters or short hex are rejected.
  expect(
    verifyStripeSignature({
      nowMs: ts * 1_000,
      payload,
      secret,
      signatureHeader: `t=${ts},v1=${sig(String(ts))}zzzz`,
    }),
  ).toBe(false);
  // Oversized / too many pairs rejected cleanly.
  expect(
    verifyStripeSignature({
      nowMs: ts * 1_000,
      payload,
      secret,
      signatureHeader: `${"k=v,".repeat(40)}t=${ts},v1=${sig(String(ts))}`,
    }),
  ).toBe(false);
  // Valid signature still passes.
  expect(
    verifyStripeSignature({
      nowMs: ts * 1_000,
      payload,
      secret,
      signatureHeader: `t=${ts},v1=${sig(String(ts))}`,
    }),
  ).toBe(true);
});

test("canonicalizeReturnUrl strips credentials, query, and hash", () => {
  expect(
    canonicalizeReturnUrl(
      "https://user:pass@app.example/billing?tab=1#section",
    ),
  ).toBe("https://app.example/billing");
});

test("getSubscriptionBinding reads cancel_at_period_end accurately", async () => {
  for (const cancelAtPeriodEnd of [true, false, undefined]) {
    const { fetchImpl } = recordingStripeFetch([
      {
        body: {
          cancel_at_period_end: cancelAtPeriodEnd,
          current_period_end: 1_900_000_000,
          current_period_start: 1_897_408_000,
          customer: "cus_1",
          id: "sub_1",
          items: { data: [{ id: "si_1", price: VALID_PRICE, quantity: 1 }] },
          metadata: { orgId: "org-1", userId: "user-1" },
          status: "active",
        },
      },
    ]);
    const binding = await getSubscriptionBinding("sub_1", {
      env: ENV,
      fetchImpl,
    });
    expect(binding?.cancelAtPeriodEnd).toBe(cancelAtPeriodEnd === true);
  }
});

test("retireStaleCheckoutSessions detects returnUrl mismatch on the current attempt", async () => {
  const now = new Date("2030-01-01T01:00:00.000Z");
  const { fetchImpl, requests } = recordingStripeFetch([
    {
      body: {
        data: [
          {
            created: now.getTime() / 1_000 - 30,
            id: "cs_current",
            metadata: { checkoutAttemptId: "attempt-1" },
            status: "open",
            success_url: "https://app.example/old-path",
          },
        ],
        has_more: false,
      },
    },
  ]);

  expect(
    await retireStaleCheckoutSessions(
      {
        canonicalReturnUrl: "https://app.example/new-path",
        customerId: "cus_1",
        currentAttemptId: "attempt-1",
        now,
        stillReserved: async () => true,
      },
      { env: ENV, fetchImpl },
    ),
  ).toBe("return_url_mismatch");
  expect(requests).toHaveLength(1);
});

test("StripeApiError preserves status 0 on transport decode errors", () => {
  expect(new StripeApiError("test", 0).status).toBe(0);
});
