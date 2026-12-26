import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingStripeSeats,
  revenuecatWebhookEvents,
} from "@tearleads/api-shared/schema";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import type { RevenueCatWebhookEvent } from "@tearleads/validators/request";
import { eq } from "drizzle-orm";
import {
  type RevenueCatWebhookOutcome,
  runRevenueCatWebhookWorkflow,
} from "../../../src/workflows/billing/revenuecatWebhook";
import { runCreateOrganizationWorkflow } from "../../../src/workflows/organizations/createOrganization";
import { createOrganizationRequestBody } from "../api";
import { getDefaultOrganizationId } from "../principalPolicy";
import { registerUser } from "../registerUser";
import {
  laterRevenueCatEvent,
  nativePlayEvent,
  readOrganizationBilling,
  revenuecatPurchaseEvent,
  withMutedConsoleError,
} from "../revenuecatWebhook";
import { updateOrganizationBillingRow } from "./billingRouteFixtures";

export async function registerBuyerWithPersonalOrg(): Promise<{
  readonly personalOrganizationId: string;
  readonly user: TestUser;
}> {
  const user = createTestUser();
  await registerUser(user);
  const personalOrganizationId = await getDefaultOrganizationId(user.userId);
  return { personalOrganizationId, user };
}

export async function createSecondaryOrganization(
  user: TestUser,
): Promise<string> {
  const request = await createOrganizationRequestBody(user);
  const created = await runCreateOrganizationWorkflow(
    db,
    request,
    "http://localhost",
  );
  return created.organizationId;
}

async function recordAppliedNativePurchaseEvent(input: {
  readonly buyerId: string;
  readonly eventTimestamp?: Date;
  readonly organizationId: string;
  readonly productId?: string;
  readonly store: string;
  readonly subscriptionId: string;
  readonly transactionId?: string;
}): Promise<void> {
  await db.insert(revenuecatWebhookEvents).values({
    appUserId: input.buyerId,
    eventId: crypto.randomUUID(),
    eventTimestamp: input.eventTimestamp ?? new Date(0),
    eventType: "INITIAL_PURCHASE",
    organizationId: input.organizationId,
    originalTransactionId: input.subscriptionId,
    outcome: "applied",
    productId: input.productId ?? "sync_solo_monthly",
    store: input.store,
    ...(input.transactionId ? { transactionId: input.transactionId } : {}),
  });
}

export async function seedNativeSubscriptionBinding(input: {
  readonly buyerId: string;
  readonly eventTimestamp?: Date;
  readonly organizationId: string;
  readonly productId?: string;
  readonly seatCount?: number;
  readonly status?: "active" | "disabled";
  readonly store?: string;
  readonly subscriptionId: string;
  readonly transactionId?: string;
}): Promise<void> {
  await updateOrganizationBillingRow(input.organizationId, {
    provider: "revenuecat",
    providerCustomerId: input.buyerId,
    providerProductId: input.productId ?? "sync_solo_monthly",
    providerSubscriptionId: input.subscriptionId,
    ...(input.seatCount !== undefined ? { seatCount: input.seatCount } : {}),
    status: input.status ?? "active",
  });
  await recordAppliedNativePurchaseEvent({
    buyerId: input.buyerId,
    ...(input.eventTimestamp ? { eventTimestamp: input.eventTimestamp } : {}),
    organizationId: input.organizationId,
    ...(input.productId ? { productId: input.productId } : {}),
    store: input.store ?? "APP_STORE",
    subscriptionId: input.subscriptionId,
    ...(input.transactionId ? { transactionId: input.transactionId } : {}),
  });
}

export function buildNativeWebhookEvent(input: {
  readonly appUserId: string;
  readonly at?: number;
  readonly environment?: string;
  readonly eventId?: string;
  readonly newProductId?: string | null;
  readonly organizationId: string;
  readonly productId?: string;
  readonly store?: string;
  readonly subscriptionId?: string;
  readonly type?: string;
}): RevenueCatWebhookEvent {
  return revenuecatPurchaseEvent(
    {
      appUserId: input.appUserId,
      at: input.at ?? Date.now(),
      organizationId: input.organizationId,
    },
    {
      entitlement_ids: ["sync"],
      ...(input.eventId ? { id: input.eventId } : {}),
      ...(input.environment !== undefined
        ? { environment: input.environment }
        : {}),
      ...(input.newProductId !== undefined
        ? { new_product_id: input.newProductId }
        : {}),
      ...(input.subscriptionId !== undefined
        ? { original_transaction_id: input.subscriptionId }
        : {}),
      product_id: input.productId ?? "sync_solo_monthly",
      store: input.store ?? "APP_STORE",
      ...(input.type ? { type: input.type } : {}),
    },
  );
}

export function laterBareRevenueCatEvent(
  initial: RevenueCatWebhookEvent,
  at: number,
  overrides: Partial<RevenueCatWebhookEvent>,
): RevenueCatWebhookEvent {
  return laterRevenueCatEvent(initial, at, {
    expiration_at_ms: undefined,
    purchased_at_ms: undefined,
    subscriber_attributes: undefined,
    ...overrides,
  });
}

export async function readRevenueCatEventOutcome(
  eventId: string,
): Promise<string | undefined> {
  const [claimed] = await db
    .select({ outcome: revenuecatWebhookEvents.outcome })
    .from(revenuecatWebhookEvents)
    .where(eq(revenuecatWebhookEvents.eventId, eventId));
  return claimed?.outcome;
}

export async function readStripeSeatBinding(organizationId: string) {
  const [row] = await db
    .select()
    .from(organizationBillingStripeSeats)
    .where(eq(organizationBillingStripeSeats.organizationId, organizationId));
  return row;
}

export async function readBillingSubscriptionId(organizationId: string) {
  return (await readOrganizationBilling(organizationId)).providerSubscriptionId;
}

export async function readBillingProductId(organizationId: string) {
  return (await readOrganizationBilling(organizationId)).providerProductId;
}

export async function expectRevenueCatErrorAlert(
  event: RevenueCatWebhookEvent,
  expectedOutcome: RevenueCatWebhookOutcome,
  expectedErrorMessage: string,
): Promise<void> {
  await withMutedConsoleError(async (errorSpy) => {
    expect(await runRevenueCatWebhookWorkflow(db, event)).toEqual(
      expectedOutcome,
    );
    expect(errorSpy).toHaveBeenCalledWith(expectedErrorMessage);
  });
}

export async function applyNativePlayPurchase(input: {
  readonly appUserId: string;
  readonly eventTimestamp?: number;
  readonly organizationId: string;
  readonly productId?: string;
  readonly store?: string;
  readonly subscriptionId: string;
  readonly type?: string;
}): Promise<RevenueCatWebhookEvent> {
  const event = {
    ...nativePlayEvent({
      appUserId: input.appUserId,
      eventTimestamp: input.eventTimestamp ?? Date.now(),
      organizationId: input.organizationId,
      ...(input.productId ? { productId: input.productId } : {}),
      subscriptionId: input.subscriptionId,
      ...(input.type ? { type: input.type } : {}),
    }),
    ...(input.store ? { store: input.store } : {}),
  };
  expect(await runRevenueCatWebhookWorkflow(db, event)).toMatchObject({
    organizationId: input.organizationId,
    status: "applied",
  });
  return event;
}

export async function seedMinimalStripeSeatRow(
  organizationId: string,
  values: {
    readonly priceId?: string;
    readonly subscriptionId: string;
    readonly subscriptionItemId: string;
  },
): Promise<void> {
  await db.insert(organizationBillingStripeSeats).values({
    organizationId,
    ...values,
  });
}

export async function readOrganizationBillingColumns(organizationId: string) {
  const [row] = await db
    .select()
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
  return row;
}
