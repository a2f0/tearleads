import { expect, test } from "bun:test";
import {
  cancelDirectStoredSubscription,
  retireCustomerCheckoutsAndCancelOrgSubscriptions,
} from "./stripeAccountDeletion";
import { StripeApiError } from "./stripeHttp";

const STRIPE_ENV = { STRIPE_SECRET_KEY: "sk_test" };
const ORG_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ORG_ID = "22222222-2222-4222-8222-222222222222";
const CUSTOMER_ID = "cus_test_123";
const NOW = new Date("2026-06-01T12:00:00.000Z");

type RouteSpec =
  | { readonly body: unknown; readonly status?: number }
  | ((key: string) => { readonly body: unknown; readonly status?: number });

function stripeDeps(routes: Readonly<Record<string, RouteSpec>>) {
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const parsed = new URL(String(input));
    const method = init?.method ?? "GET";
    const key = `${method} ${parsed.pathname}`;
    const entry = routes[key];
    const resolved =
      typeof entry === "function"
        ? entry(key)
        : (entry ?? { body: { error: `unexpected ${key}` }, status: 500 });
    return new Response(JSON.stringify(resolved.body), {
      headers: { "Content-Type": "application/json" },
      status: resolved.status ?? 200,
    });
  }) as unknown as typeof fetch;
  return { env: STRIPE_ENV, fetchImpl };
}

function runRetire(routes: Readonly<Record<string, RouteSpec>>) {
  return retireCustomerCheckoutsAndCancelOrgSubscriptions(
    { customerId: CUSTOMER_ID, now: NOW, organizationId: ORG_ID },
    stripeDeps(routes),
  );
}

test("voids incomplete inline subscription invoice and skips foreign org subscriptions", async () => {
  const voidedInvoices: string[] = [];
  const cancelledSubs: string[] = [];
  const result = await runRetire({
    "GET /v1/checkout/sessions": { body: { data: [], has_more: false } },
    "GET /v1/subscriptions": {
      body: {
        data: [
          {
            id: "sub_incomplete",
            latest_invoice: "in_unpaid_1",
            metadata: { orgId: ORG_ID },
            status: "incomplete",
          },
          {
            id: "sub_foreign",
            metadata: { orgId: OTHER_ORG_ID },
            status: "active",
          },
        ],
        has_more: false,
      },
    },
    "POST /v1/invoices/in_unpaid_1/void": () => {
      voidedInvoices.push("in_unpaid_1");
      return { body: { id: "in_unpaid_1", status: "void" } };
    },
    "POST /v1/subscriptions/sub_foreign": () => {
      cancelledSubs.push("sub_foreign");
      return { body: { cancel_at: 1800000000, id: "sub_foreign" } };
    },
  });
  expect(result).toEqual({ cancelledSubscription: false });
  expect(voidedInvoices).toEqual(["in_unpaid_1"]);
  expect(cancelledSubs).toEqual([]);
});

test("cancels at period end when payment wins the invoice-void race", async () => {
  const cancelledSubs: string[] = [];
  const result = await runRetire({
    "GET /v1/checkout/sessions": { body: { data: [], has_more: false } },
    "GET /v1/invoices/in_paid_race": {
      body: { id: "in_paid_race", status: "paid" },
    },
    "GET /v1/subscriptions": {
      body: {
        data: [
          {
            id: "sub_raced_inline",
            latest_invoice: "in_paid_race",
            metadata: { orgId: ORG_ID },
            status: "incomplete",
          },
        ],
        has_more: false,
      },
    },
    "GET /v1/subscriptions/sub_raced_inline": {
      body: {
        id: "sub_raced_inline",
        metadata: { orgId: ORG_ID },
        status: "active",
      },
    },
    "POST /v1/invoices/in_paid_race/void": {
      body: { error: { message: "invoice paid" } },
      status: 400,
    },
    "POST /v1/subscriptions/sub_raced_inline": () => {
      cancelledSubs.push("sub_raced_inline");
      return { body: { cancel_at: 1800000000, id: "sub_raced_inline" } };
    },
  });
  expect(result).toEqual({ cancelledSubscription: true });
  expect(cancelledSubs).toEqual(["sub_raced_inline"]);
});

test("cancels at period end when payment wins the checkout-session-expire race", async () => {
  const cancelledSubs: string[] = [];
  const created = Math.floor(NOW.getTime() / 1_000) - 30;
  const result = await runRetire({
    "GET /v1/checkout/sessions": {
      body: {
        data: [{ created, id: "cs_raced", status: "open" }],
        has_more: false,
      },
    },
    "GET /v1/checkout/sessions/cs_raced": {
      body: {
        created,
        id: "cs_raced",
        payment_status: "paid",
        status: "complete",
        subscription: "sub_from_raced_cs",
      },
    },
    "GET /v1/subscriptions": {
      body: {
        data: [
          {
            id: "sub_from_raced_cs",
            metadata: { orgId: ORG_ID },
            status: "active",
          },
        ],
        has_more: false,
      },
    },
    "POST /v1/checkout/sessions/cs_raced/expire": {
      body: { error: { message: "already complete" } },
      status: 400,
    },
    "POST /v1/subscriptions/sub_from_raced_cs": () => {
      cancelledSubs.push("sub_from_raced_cs");
      return { body: { cancel_at: 1800000000, id: "sub_from_raced_cs" } };
    },
  });
  expect(result).toEqual({ cancelledSubscription: true });
  expect(cancelledSubs).toEqual(["sub_from_raced_cs"]);
});

test("fails closed with 502 when a completed Checkout Session is still settling with no subscription yet", async () => {
  await expect(
    runRetire({
      "GET /v1/checkout/sessions": {
        body: {
          data: [
            {
              created: Math.floor(NOW.getTime() / 1_000) - 60,
              id: "cs_settling",
              payment_status: "unpaid",
              status: "complete",
            },
          ],
          has_more: false,
        },
      },
      "GET /v1/subscriptions": { body: { data: [], has_more: false } },
    }),
  ).rejects.toThrow(StripeApiError);
});

test("fails closed with 502 when a completed Checkout Session subscription is missing from the customer subscription list", async () => {
  await expect(
    runRetire({
      "GET /v1/checkout/sessions": {
        body: {
          data: [
            {
              created: Math.floor(NOW.getTime() / 1_000) - 3600 * 4,
              id: "cs_missing_sub",
              payment_status: "paid",
              status: "complete",
              subscription: "sub_not_listed",
            },
          ],
          has_more: false,
        },
      },
      "GET /v1/subscriptions": { body: { data: [], has_more: false } },
    }),
  ).rejects.toThrow(StripeApiError);
});

test("cancelDirectStoredSubscription handles live cancellation, already-canceled terminal state, and foreign org isolation", async () => {
  const cancelled: string[] = [];
  const live = await cancelDirectStoredSubscription(
    { organizationId: ORG_ID, subscriptionId: "sub_direct_live" },
    stripeDeps({
      "GET /v1/subscriptions/sub_direct_live": {
        body: {
          customer: CUSTOMER_ID,
          id: "sub_direct_live",
          metadata: { orgId: ORG_ID },
          status: "active",
        },
      },
      "POST /v1/subscriptions/sub_direct_live": () => {
        cancelled.push("sub_direct_live");
        return { body: { cancel_at: 1800000000, id: "sub_direct_live" } };
      },
    }),
  );
  expect(live).toEqual({
    cancelled: true,
    customerId: CUSTOMER_ID,
    verifiedTerminal: true,
  });
  expect(cancelled).toEqual(["sub_direct_live"]);

  const terminal = await cancelDirectStoredSubscription(
    { organizationId: ORG_ID, subscriptionId: "sub_direct_done" },
    stripeDeps({
      "GET /v1/subscriptions/sub_direct_done": {
        body: {
          customer: CUSTOMER_ID,
          id: "sub_direct_done",
          metadata: { orgId: ORG_ID },
          status: "canceled",
        },
      },
    }),
  );
  expect(terminal).toEqual({
    cancelled: false,
    customerId: CUSTOMER_ID,
    verifiedTerminal: true,
  });

  const foreign = await cancelDirectStoredSubscription(
    { organizationId: ORG_ID, subscriptionId: "sub_foreign_direct" },
    stripeDeps({
      "GET /v1/subscriptions/sub_foreign_direct": {
        body: {
          customer: CUSTOMER_ID,
          id: "sub_foreign_direct",
          metadata: { orgId: OTHER_ORG_ID },
          status: "active",
        },
      },
    }),
  );
  expect(foreign).toEqual({
    cancelled: false,
    customerId: null,
    verifiedTerminal: false,
  });
});

test("fails closed with 502 when a live subscription on the customer has missing or empty orgId metadata", async () => {
  await expect(
    runRetire({
      "GET /v1/checkout/sessions": { body: { data: [], has_more: false } },
      "GET /v1/subscriptions": {
        body: {
          data: [
            {
              id: "sub_missing_org_id",
              metadata: {},
              status: "active",
            },
          ],
          has_more: false,
        },
      },
    }),
  ).rejects.toThrow(StripeApiError);

  await expect(
    cancelDirectStoredSubscription(
      { organizationId: ORG_ID, subscriptionId: "sub_empty_org_id" },
      stripeDeps({
        "GET /v1/subscriptions/sub_empty_org_id": {
          body: {
            customer: CUSTOMER_ID,
            id: "sub_empty_org_id",
            metadata: { orgId: "" },
            status: "active",
          },
        },
      }),
    ),
  ).rejects.toThrow(StripeApiError);
});
