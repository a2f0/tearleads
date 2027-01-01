import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingStripeSeats,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { registerAndAuthenticateWithOrganization } from "../registerUser";
import { activeStripePrice } from "./stripeCatalog";

export const SEAT_SYNC_NOW = new Date("2026-07-15T00:00:00.000Z");
export const SEAT_SYNC_PERIOD_START = new Date(1_783_036_800 * 1000);
export const SEAT_SYNC_PERIOD_END = new Date(1_785_715_200 * 1000);

export interface StripeSeatSyncRequest {
  readonly body: string;
  readonly idempotencyKey: string | null;
  readonly url: string;
}

function defaultPriceIdForQuantity(quantity: number): string {
  if (quantity <= 1) return "price_sync";
  return quantity <= 5 ? "price_team_5" : "price_team_10";
}

function buildSeatSyncRow(input: {
  readonly appliedPaidCapacity: number;
  readonly appliedRevision?: number;
  readonly desiredPaidCapacity: number;
  readonly desiredRenewalQuantity: number;
  readonly desiredRevision?: number;
  readonly nextAttemptAt?: Date;
  readonly organizationId: string;
  readonly periodEnd?: Date;
  readonly periodKey?: string;
  readonly periodStart?: Date;
  readonly priceId?: string;
  readonly subscriptionId: string;
  readonly subscriptionItemId: string;
}) {
  return {
    appliedPaidCapacity: input.appliedPaidCapacity,
    ...(input.appliedRevision !== undefined
      ? { appliedRevision: input.appliedRevision }
      : {}),
    ...(input.periodKey !== undefined
      ? { appliedSeatPeriodKey: input.periodKey }
      : {}),
    billingPeriodEndsAt: input.periodEnd ?? SEAT_SYNC_PERIOD_END,
    billingPeriodStartsAt: input.periodStart ?? SEAT_SYNC_PERIOD_START,
    desiredPaidCapacity: input.desiredPaidCapacity,
    desiredRenewalQuantity: input.desiredRenewalQuantity,
    ...(input.desiredRevision !== undefined
      ? { desiredRevision: input.desiredRevision }
      : {}),
    ...(input.periodKey !== undefined
      ? { desiredSeatPeriodKey: input.periodKey }
      : {}),
    ...(input.nextAttemptAt ? { nextAttemptAt: input.nextAttemptAt } : {}),
    organizationId: input.organizationId,
    priceId: input.priceId ?? "price_sync",
    subscriptionId: input.subscriptionId,
    subscriptionItemId: input.subscriptionItemId,
  };
}

export async function insertStripeSeatSyncState(input: {
  readonly appliedPaidCapacity: number;
  readonly desiredPaidCapacity: number;
  readonly desiredRenewalQuantity: number;
}) {
  const organizationId = crypto.randomUUID();
  const subscriptionId = `sub_${organizationId}`;
  const subscriptionItemId = `si_${organizationId}`;
  await db.insert(organizationBilling).values({
    currentPeriodEndsAt: SEAT_SYNC_PERIOD_END,
    currentPeriodStartsAt: SEAT_SYNC_PERIOD_START,
    organizationId,
    seatCount: input.desiredPaidCapacity,
    seatPeriodKey: "period-1",
    status: "active",
  });
  await db.insert(organizationBillingStripeSeats).values(
    buildSeatSyncRow({
      ...input,
      desiredRevision: 1,
      nextAttemptAt: SEAT_SYNC_NOW,
      organizationId,
      periodKey: "period-1",
      subscriptionId,
      subscriptionItemId,
    }),
  );
  return { organizationId, subscriptionId, subscriptionItemId };
}

export async function seedRegisteredStripeSeatOrg(input: {
  readonly appliedPaidCapacity: number;
  readonly appliedRevision?: number;
  readonly billingProviderProductId?: string;
  readonly billingProviderSubscriptionId?: string;
  readonly billingSeatCount?: number;
  readonly billingStatus?: "active" | "disabled";
  readonly desiredPaidCapacity: number;
  readonly desiredRenewalQuantity: number;
  readonly desiredRevision?: number;
  readonly disabledAt?: Date;
  readonly nextAttemptAt?: Date;
  readonly periodEnd?: Date;
  readonly periodKey?: string;
  readonly periodStart?: Date;
  readonly priceId?: string;
  readonly provider?: "revenuecat";
  readonly subscriptionIdPrefix?: string;
  readonly subscriptionItemIdPrefix?: string;
  readonly trialEndsAt?: Date | null;
}) {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  const subscriptionId = `${input.subscriptionIdPrefix ?? "sub_"}${organizationId}`;
  const subscriptionItemId = `${input.subscriptionItemIdPrefix ?? "si_"}${organizationId}`;
  await db
    .update(organizationBilling)
    .set({
      currentPeriodEndsAt: input.periodEnd ?? SEAT_SYNC_PERIOD_END,
      currentPeriodStartsAt: input.periodStart ?? SEAT_SYNC_PERIOD_START,
      ...(input.disabledAt ? { disabledAt: input.disabledAt } : {}),
      ...(input.provider
        ? { provider: input.provider, providerCustomerId: admin.userId }
        : {}),
      ...(input.billingProviderProductId
        ? { providerProductId: input.billingProviderProductId }
        : {}),
      ...(input.billingProviderSubscriptionId !== undefined
        ? { providerSubscriptionId: input.billingProviderSubscriptionId }
        : input.provider
          ? { providerSubscriptionId: subscriptionItemId }
          : {}),
      seatCount: input.billingSeatCount ?? input.desiredPaidCapacity,
      ...(input.periodKey !== undefined
        ? { seatPeriodKey: input.periodKey }
        : {}),
      status: input.billingStatus ?? "active",
      ...(input.trialEndsAt !== undefined
        ? { trialEndsAt: input.trialEndsAt }
        : {}),
    })
    .where(eq(organizationBilling.organizationId, organizationId));
  await db
    .delete(organizationBillingStripeSeats)
    .where(eq(organizationBillingStripeSeats.organizationId, organizationId));
  await db.insert(organizationBillingStripeSeats).values(
    buildSeatSyncRow({
      ...input,
      organizationId,
      subscriptionId,
      subscriptionItemId,
    }),
  );
  return { admin, organizationId, subscriptionId, subscriptionItemId };
}

export async function readStripeSeatSyncRow(organizationId: string) {
  const [saved] = await db
    .select()
    .from(organizationBillingStripeSeats)
    .where(eq(organizationBillingStripeSeats.organizationId, organizationId));
  return saved;
}

export function createStripeSeatSyncFetch(input: {
  readonly customerId?: string;
  readonly organizationId: string;
  readonly periodEnd?: Date;
  readonly periodStart?: Date;
  readonly postStatuses?: readonly number[];
  readonly priceId?: string;
  readonly quantity?: number;
  readonly requests?: StripeSeatSyncRequest[];
  readonly status?: string;
  readonly subscriptionId?: string;
  readonly subscriptionItemId: string;
  readonly unitAmount?: number;
}): typeof fetch {
  const statuses = [...(input.postStatuses ?? [])];
  const priceId =
    input.priceId ?? defaultPriceIdForQuantity(input.quantity ?? 1);
  const periodStartSec = Math.floor(
    (input.periodStart ?? SEAT_SYNC_PERIOD_START).getTime() / 1_000,
  );
  const periodEndSec = Math.floor(
    (input.periodEnd ?? SEAT_SYNC_PERIOD_END).getTime() / 1_000,
  );
  return (async (request: RequestInfo | URL, init?: RequestInit) => {
    const url = String(request);
    if ((init?.method ?? "GET") === "GET") {
      return Response.json({
        id: input.subscriptionId ?? "sub_test",
        status: input.status ?? "active",
        current_period_start: periodStartSec,
        current_period_end: periodEndSec,
        ...(input.customerId ? { customer: input.customerId } : {}),
        metadata: { orgId: input.organizationId, userId: "user-1" },
        items: {
          data: [
            {
              id: input.subscriptionItemId,
              quantity: 1,
              price:
                input.unitAmount !== undefined
                  ? activeStripePrice(priceId, input.unitAmount)
                  : { id: priceId },
            },
          ],
        },
      });
    }
    input.requests?.push({
      body: String(init?.body ?? ""),
      idempotencyKey: new Headers(init?.headers).get("Idempotency-Key"),
      url,
    });
    return new Response("{}", { status: statuses.shift() ?? 200 });
  }) as typeof fetch;
}

export async function registerTrialOrganization() {
  const organizationId = await registerAndAuthenticateWithOrganization(
    createTestUser(),
  );
  const [trial] = await db
    .select({ trialEndsAt: organizationBilling.trialEndsAt })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
  invariant(trial?.trialEndsAt, "expected provisioned trial");
  return {
    expiredAt: new Date(trial.trialEndsAt.getTime() + 1),
    organizationId,
    trialEndsAt: trial.trialEndsAt,
  };
}
