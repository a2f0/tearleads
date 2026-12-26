import { afterEach, expect, test } from "bun:test";
import type { OrganizationBillingHistoryEntry } from "@tearleads/client-sdk";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { createBillingHistoryEntryFixture as entry } from "../../../../test/helpers/org-manager/billingFixtures";
import {
  formatMiniAppDate,
  formatMiniAppDateTime,
} from "../../../utils/formatMiniAppDate";
import { ORG_MANAGER_LABELS } from "../labels";
import { BillingHistory } from "./BillingHistory";

afterEach(() => cleanup());

const ENTRIES: ReadonlyArray<OrganizationBillingHistoryEntry> = [
  entry({
    id: "renewal",
    eventType: "RENEWAL",
    occurredAt: "2026-07-10T12:00:00.000Z",
    productId: "sync_solo_monthly",
    transactionId: "transaction-2",
  }),
  entry({
    id: "ignored-cancellation",
    eventType: "CANCELLATION",
    outcome: "ignored",
    occurredAt: "2026-07-05T12:00:00.000Z",
  }),
  entry({
    id: "initial-purchase",
    eventType: "INITIAL_PURCHASE",
    occurredAt: "2026-07-01T12:00:00.000Z",
    productId: "sync_solo_monthly",
    transactionId: "transaction-1",
  }),
];

function invoiceEntry(
  overrides: Partial<OrganizationBillingHistoryEntry>,
): OrganizationBillingHistoryEntry {
  return entry({
    category: "invoice",
    provider: "stripe",
    eventType: "INVOICE_PAID",
    ...overrides,
  });
}

function paidThreeSeatInvoice(
  overrides: Partial<OrganizationBillingHistoryEntry>,
): OrganizationBillingHistoryEntry {
  return invoiceEntry({
    seatCount: 3,
    unitAmount: 499,
    currency: "usd",
    interval: "month",
    intervalCount: 1,
    totalAmount: 842,
    totalCurrency: "usd",
    ...overrides,
  });
}

function renderHistory(
  entries: ReadonlyArray<OrganizationBillingHistoryEntry> | null,
  options: { readonly error?: string | null; readonly loading?: boolean } = {},
) {
  return render(
    <BillingHistory
      entries={entries}
      error={options.error ?? null}
      loading={options.loading ?? false}
    />,
  );
}

function openEventsTab(view: ReturnType<typeof renderHistory>): void {
  fireEvent.click(
    view.getByRole("tab", {
      name: ORG_MANAGER_LABELS.billingHistoryEventsTab,
    }),
  );
}

test("renders both tabs with the activity tab selected", () => {
  const view = renderHistory(ENTRIES);
  const activityTab = view.getByRole("tab", {
    name: ORG_MANAGER_LABELS.billingHistoryActivityTab,
  });
  const eventsTab = view.getByRole("tab", {
    name: ORG_MANAGER_LABELS.billingHistoryEventsTab,
  });
  expect(activityTab.getAttribute("aria-selected")).toBe("true");
  expect(eventsTab.getAttribute("aria-selected")).toBe("false");
});

test("the activity tab shows friendly labels for applied events only", () => {
  const view = renderHistory(ENTRIES);
  expect(view.getByText("Renewed")).toBeDefined();
  expect(view.getByText("Subscription started")).toBeDefined();
  expect(
    view.getByText(formatMiniAppDateTime("2026-07-10T12:00:00.000Z")),
  ).toBeDefined();
  // The ignored cancellation changed nothing, so it is not activity.
  expect(view.queryByText("Cancellation scheduled")).toBeNull();
  // Raw event types belong to the events tab.
  expect(view.queryByText("RENEWAL")).toBeNull();
  expect(view.queryByText("INITIAL_PURCHASE")).toBeNull();
});

test("switching to the events tab shows every raw event and its outcome", () => {
  const view = renderHistory(ENTRIES);
  openEventsTab(view);
  expect(
    view
      .getByRole("tab", { name: ORG_MANAGER_LABELS.billingHistoryEventsTab })
      .getAttribute("aria-selected"),
  ).toBe("true");
  expect(view.getByText("RENEWAL")).toBeDefined();
  expect(view.getByText("CANCELLATION")).toBeDefined();
  expect(view.getByText("INITIAL_PURCHASE")).toBeDefined();
  expect(view.getAllByText("Outcome: applied")).toHaveLength(2);
  expect(view.getAllByText("Outcome: ignored")).toHaveLength(1);
  expect(view.getAllByText("Provider: RevenueCat")).toHaveLength(3);
  expect(
    view.getByText(formatMiniAppDateTime("2026-07-05T12:00:00.000Z")),
  ).toBeDefined();
  // Friendly labels belong to the activity tab.
  expect(view.queryByText("Renewed")).toBeNull();

  // Switching back restores the friendly activity view.
  fireEvent.click(
    view.getByRole("tab", {
      name: ORG_MANAGER_LABELS.billingHistoryActivityTab,
    }),
  );
  expect(view.getByText("Renewed")).toBeDefined();
  expect(view.queryByText("RENEWAL")).toBeNull();
});

test("an unknown event type falls back to a title-cased label", () => {
  const view = renderHistory([entry({ eventType: "BILLING_ISSUE" })]);
  expect(view.getByText("Billing issue")).toBeDefined();
});

function expectVisibleTexts(
  view: ReturnType<typeof renderHistory>,
  texts: ReadonlyArray<string>,
): void {
  for (const text of texts) {
    expect(view.getByText(text)).toBeDefined();
  }
}

test("activity reports licensed seats, rate, and the exact provider-paid total", () => {
  const view = renderHistory([
    paidThreeSeatInvoice({
      id: "invoice-in_123",
      occurredAt: "2026-07-20T12:00:00.000Z",
      invoiceId: "in_123",
      subscriptionId: "sub_123",
      billingReason: "subscription_cycle",
      priceId: "price_monthly",
      // The provider's prorated total is authoritative. 3 x $4.99 would
      // be $14.97, so the UI must not derive or replace this value.
      totalAmount: 842,
      periodStartsAt: "2026-07-20T12:00:00.000Z",
      periodEndsAt: "2026-08-01T12:00:00.000Z",
    }),
  ]);

  expectVisibleTexts(view, [
    "Invoice paid",
    "3 licensed seats",
    "Plan price: $4.99/month",
    "Paid: $8.42",
    "Invoice reason: Subscription renewal",
    formatMiniAppDateTime("2026-07-20T12:00:00.000Z"),
  ]);
  expect(view.queryByText(/14\.97/)).toBeNull();
});

test("activity reports licensed seat changes without assignment counts", () => {
  const view = renderHistory([
    entry({
      id: "seat-change-1",
      category: "seat",
      provider: "internal",
      eventType: "licensed_seat_count_increased",
      seatCount: 3,
      seatDelta: 2,
      activeSeatCount: 2,
    }),
  ]);

  expect(view.getByText("Licensed seats increased")).toBeDefined();
  expect(view.getByText("3 licensed seats")).toBeDefined();
  expect(view.getByText("Licensed seat change: +2")).toBeDefined();
  expect(view.queryByText(/active seat assignment/)).toBeNull();
  expect(view.getByText("Cost unavailable for this seat event")).toBeDefined();
});

test("a lifecycle seat snapshot names unavailable cost data", () => {
  const view = renderHistory([entry({ id: "renewal-seats", seatCount: 4 })]);

  expect(view.getByText("4 licensed seats")).toBeDefined();
  expect(view.getByText("Plan price unavailable for this event")).toBeDefined();
});

test("free-trial lifecycle activity explains capacity, cost, and expiration", () => {
  const periodStartsAt = "2026-07-01T12:00:00.000Z";
  const periodEndsAt = "2026-07-08T12:00:00.000Z";
  const view = renderHistory([
    entry({
      activeSeatCount: 0,
      eventType: "free_trial_expired",
      id: "trial-expired",
      occurredAt: periodEndsAt,
      periodEndsAt,
      periodStartsAt,
      provider: "internal",
      seatCount: 0,
      seatDelta: -10,
    }),
    entry({
      activeSeatCount: 1,
      eventType: "free_trial_initialized",
      id: "trial-initialized",
      periodEndsAt,
      periodStartsAt,
      provider: "internal",
      seatCount: 10,
      seatDelta: 10,
    }),
  ]);

  expect(view.getByText("Free trial started")).toBeDefined();
  expect(view.getByText("Free trial expired")).toBeDefined();
  expect(view.getByText("10 licensed seats")).toBeDefined();
  expect(view.getByText("0 licensed seats")).toBeDefined();
  expect(view.getByText("Licensed seat change: +10")).toBeDefined();
  expect(view.getByText("Licensed seat change: -10")).toBeDefined();
  expect(
    view.getByText("Free trial access granted at no charge"),
  ).toBeDefined();
  expect(
    view.getByText("Free trial ended and sync was disabled"),
  ).toBeDefined();
  expect(
    view.getAllByText(
      `Trial period: ${formatMiniAppDate(periodStartsAt)} – ${formatMiniAppDate(periodEndsAt)}`,
    ),
  ).toHaveLength(2);
  expect(view.queryByText("Plan price unavailable for this event")).toBeNull();
});

test("a native lifecycle event shows its fixed tier capacity and price", () => {
  const view = renderHistory([
    entry({
      id: "team-10-purchase",
      productId: "sync_team_10_monthly_staging:monthly",
      seatCount: 10,
      unitAmount: 2_000,
      currency: "usd",
      interval: "month",
      intervalCount: 1,
    }),
  ]);

  expect(view.getByText("10 licensed seats")).toBeDefined();
  expect(view.getByText("USD list price: $20.00/month")).toBeDefined();
  expect(view.queryByText("Paid total unavailable")).toBeNull();
});

test("activity preserves a provider-reported zero paid total", () => {
  const view = renderHistory([
    invoiceEntry({
      id: "zero-invoice",
      currency: "usd",
      totalAmount: 0,
      totalCurrency: "usd",
    }),
  ]);

  expect(view.getByText("Paid: $0.00")).toBeDefined();
});

test("events expose provider details and raw billing identifiers", () => {
  const view = renderHistory([
    paidThreeSeatInvoice({
      id: "invoice-in_raw",
      priceId: "price_raw",
      subscriptionId: "sub_raw",
      billingReason: "subscription_update",
      invoiceId: "in_raw",
    }),
  ]);
  openEventsTab(view);

  expectVisibleTexts(view, [
    "Category: Invoice",
    "Provider: Stripe",
    "Outcome: applied",
    "Price ID: price_raw",
    "Subscription ID: sub_raw",
    "Invoice ID: in_raw",
    "3 licensed seats",
    "Plan price: $4.99/month",
    "Paid: $8.42",
    "Invoice reason: Subscription update",
  ]);
});

test("invoice activity names unavailable financial facts", () => {
  const view = renderHistory([invoiceEntry({ id: "partial-invoice" })]);

  expect(view.queryByText("Paid total unavailable")).toBeNull();
  expect(view.getByText("Licensed seat count unavailable")).toBeDefined();
  expect(view.getByText("Plan price unavailable")).toBeDefined();
});

test("a proration-only invoice keeps its exact total without inventing seat facts", () => {
  const view = renderHistory([
    invoiceEntry({
      id: "proration-only-invoice",
      billingReason: "subscription_update",
      currency: "usd",
      totalAmount: 317,
      totalCurrency: "usd",
    }),
  ]);

  expect(view.getByText("Paid: $3.17")).toBeDefined();
  expect(view.getByText("Licensed seat count unavailable")).toBeDefined();
  expect(view.getByText("Plan price unavailable")).toBeDefined();
});

test("entries with unavailable billing facts omit empty detail rows", () => {
  const view = renderHistory([entry({ id: "unavailable-entry" })]);

  expect(view.getByText("Subscription started")).toBeDefined();
  expect(view.queryByText(/^Paid:/)).toBeNull();
  expect(view.queryByText(/^Plan price:/)).toBeNull();
  expect(view.queryByText(/licensed seat/)).toBeNull();
  expect(
    view.getByText("Seat and plan price unavailable for this event"),
  ).toBeDefined();
  expect(view.queryByText("Paid total unavailable")).toBeNull();
});

test("shows the empty state on both tabs when there are no events", () => {
  const view = renderHistory([]);
  expect(view.getByText(ORG_MANAGER_LABELS.billingHistoryEmpty)).toBeDefined();
  openEventsTab(view);
  expect(view.getByText(ORG_MANAGER_LABELS.billingHistoryEmpty)).toBeDefined();
});

test("the activity tab shows the empty state when nothing was applied", () => {
  const view = renderHistory([
    entry({ eventType: "CANCELLATION", outcome: "ignored" }),
  ]);
  expect(view.getByText(ORG_MANAGER_LABELS.billingHistoryEmpty)).toBeDefined();
  openEventsTab(view);
  expect(view.getByText("CANCELLATION")).toBeDefined();
});

test("shows a loading hint before the history resolves", () => {
  const view = renderHistory(null, { loading: true });
  expect(
    view.getByText(ORG_MANAGER_LABELS.loadingBillingHistory),
  ).toBeDefined();
});

test("shows the load error instead of the lists", () => {
  const view = renderHistory(null, {
    error: ORG_MANAGER_LABELS.failedLoadBillingHistory,
  });
  expect(
    view.getByText(ORG_MANAGER_LABELS.failedLoadBillingHistory),
  ).toBeDefined();
  expect(view.queryByText(ORG_MANAGER_LABELS.billingHistoryEmpty)).toBeNull();
});
