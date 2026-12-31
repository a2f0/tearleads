import { expect, test } from "bun:test";
import {
  expectOkBillingHistory,
  registerBillingOrg,
  requestBillingRoute,
} from "../../../test/helpers/billing/billingRouteFixtures";
import {
  clearBillingHistory,
  insertSeatEvent,
  insertWebhookEvent,
} from "../../../test/helpers/organizations/organizationBillingHistory";
import { routeApp } from "../../routeApp";

const NO_CATALOG_FACTS = {
  currency: null,
  interval: null,
  intervalCount: null,
  seatCount: null,
  unitAmount: null,
} as const;

test("catalog facts require an applied recognized grant", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
  await clearBillingHistory(organizationId);
  const base = Date.parse("2026-07-04T00:00:00.000Z");
  const expirationEventId = "revoked-tier";

  await insertWebhookEvent({
    appUserId: admin.userId,
    eventId: expirationEventId,
    eventTimestamp: new Date(base),
    eventType: "EXPIRATION",
    organizationId,
    outcome: "applied",
    productId: "sync_team_10_monthly_staging:monthly",
    store: "PLAY_STORE",
  });
  await insertSeatEvent({
    activeSeatCount: 0,
    createdAt: new Date(base),
    eventType: "licensed_seat_count_reset",
    organizationId,
    seatCount: 0,
    seatDelta: -10,
    sourceId: expirationEventId,
    sourceType: "provider_event",
  });
  const unenriched: ReadonlyArray<
    readonly [
      string,
      number,
      string,
      "applied" | "ignored",
      string,
      string | null,
    ]
  > = [
    [
      "00000000-0000-4000-8000-000000000061",
      1_000,
      "INITIAL_PURCHASE",
      "ignored",
      "sync_team_10_monthly_staging:monthly",
      "PLAY_STORE",
    ],
    [
      "00000000-0000-4000-8000-000000000062",
      2_000,
      "RENEWAL",
      "applied",
      "unrecognized_product",
      "PLAY_STORE",
    ],
    [
      "00000000-0000-4000-8000-000000000063",
      3_000,
      "INITIAL_PURCHASE",
      "applied",
      "sync_team_5_monthly",
      "PROMOTIONAL",
    ],
    [
      "00000000-0000-4000-8000-000000000064",
      4_000,
      "INITIAL_PURCHASE",
      "applied",
      "sync_team_10_monthly_staging:monthly",
      null,
    ],
  ];
  for (const [
    id,
    offsetMs,
    eventType,
    outcome,
    productId,
    store,
  ] of unenriched) {
    await insertWebhookEvent({
      appUserId: admin.userId,
      eventTimestamp: new Date(base + offsetMs),
      eventType,
      id,
      organizationId,
      outcome,
      productId,
      store,
    });
  }

  const history = await expectOkBillingHistory(
    await requestBillingRoute(
      routeApp,
      `/organizations/${organizationId}/billing/history`,
      { user: admin },
    ),
  );
  expect(history.entries).toHaveLength(5);
  expect(history.entries[0]).toMatchObject({
    ...NO_CATALOG_FACTS,
    productId: "sync_team_10_monthly_staging:monthly",
  });
  expect(history.entries[1]).toMatchObject({
    ...NO_CATALOG_FACTS,
    productId: "sync_team_5_monthly",
  });
  expect(history.entries[2]).toMatchObject({
    ...NO_CATALOG_FACTS,
    productId: "unrecognized_product",
  });
  expect(history.entries[3]).toMatchObject({
    ...NO_CATALOG_FACTS,
    outcome: "ignored",
  });
  expect(history.entries[4]).toMatchObject({
    ...NO_CATALOG_FACTS,
    eventType: "EXPIRATION",
    seatCount: 0,
    seatDelta: -10,
  });
});

test("sandbox and trial lifecycle events never imply a paid total", async () => {
  const { organizationId, user: admin } = await registerBillingOrg();
  await clearBillingHistory(organizationId);
  const base = Date.parse("2026-07-05T00:00:00.000Z");

  await insertWebhookEvent({
    appUserId: admin.userId,
    currency: "USD",
    environment: "SANDBOX",
    eventTimestamp: new Date(base),
    eventType: "INITIAL_PURCHASE",
    organizationId,
    outcome: "applied",
    periodType: "NORMAL",
    priceInPurchasedCurrencyMinor: 2_000,
    productId: "sync_team_10_monthly_staging:monthly",
    store: "PLAY_STORE",
  });
  await insertWebhookEvent({
    appUserId: admin.userId,
    currency: "USD",
    environment: "PRODUCTION",
    eventTimestamp: new Date(base + 1_000),
    eventType: "RENEWAL",
    organizationId,
    outcome: "applied",
    periodType: "TRIAL",
    priceInPurchasedCurrencyMinor: 0,
    productId: "sync_team_10_monthly_staging:monthly",
    store: "APP_STORE",
  });

  const history = await expectOkBillingHistory(
    await requestBillingRoute(
      routeApp,
      `/organizations/${organizationId}/billing/history`,
      { user: admin },
    ),
  );
  expect(history.entries).toHaveLength(2);
  expect(history.entries[0]).toMatchObject({
    environment: "production",
    totalAmount: null,
    totalCurrency: null,
  });
  expect(history.entries[1]).toMatchObject({
    environment: "sandbox",
    totalAmount: null,
    totalCurrency: null,
  });
});
