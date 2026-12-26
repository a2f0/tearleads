import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  revenuecatWebhookEvents,
  users,
} from "@tearleads/api-shared/schema";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import { registerUser } from "../registerUser";
import { updateOrganizationBillingRow } from "./billingRouteFixtures";

export const REVENUECAT_TRANSFER_ENV = {
  REVENUECAT_ALLOW_SANDBOX_EVENTS: "true",
  REVENUECAT_PROJECT_ID: "proj_1",
  REVENUECAT_V2_SECRET_KEY: "sk_test",
} as NodeJS.ProcessEnv;

export async function registerPersonalOrganization(): Promise<{
  readonly organizationId: string;
  readonly user: TestUser;
}> {
  const user = createTestUser();
  await registerUser(user);
  const [registered] = await db
    .select({ organizationId: users.defaultOrganizationId })
    .from(users)
    .where(eq(users.id, user.userId));
  if (!registered) {
    throw new Error("expected registered user");
  }
  return { organizationId: registered.organizationId, user };
}

export async function registerRestoreOrganization(): Promise<{
  readonly organizationId: string;
  readonly user: TestUser;
}> {
  const destination = await registerPersonalOrganization();
  await updateOrganizationBillingRow(destination.organizationId, {
    nativeRestoreUserId: destination.user.userId,
  });
  return destination;
}

export function seedActiveNativeBillingRow(input: {
  readonly organizationId: string;
  readonly productId?: string;
  readonly seatCount?: number;
  readonly subscriptionId: string;
  readonly userId: string;
}) {
  return updateOrganizationBillingRow(input.organizationId, {
    provider: "revenuecat",
    providerCustomerId: input.userId,
    providerProductId: input.productId ?? "sync_team_5_monthly:monthly",
    providerSubscriptionId: input.subscriptionId,
    seatCount: input.seatCount ?? 5,
    status: "active",
  });
}

export function playStoreTransferFetch(
  subscriptionId = "GPA.transfer-webhook",
  options: { readonly includeStatus?: boolean } = {},
): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/products/")) {
      return Response.json({
        store_identifier: "sync_team_5_monthly:monthly",
      });
    }
    return Response.json({
      items: [
        {
          current_period_ends_at: "2030-02-01T00:00:00Z",
          current_period_starts_at: "2030-01-01T00:00:00Z",
          environment: "sandbox",
          gives_access: true,
          product_id: "prod_team_5",
          ...(options.includeStatus === false ? {} : { status: "active" }),
          store: "play_store",
          store_subscription_identifier: subscriptionId,
        },
      ],
    });
  }) as typeof fetch;
}

export function createTransferEvent(input: {
  readonly environment?: string;
  readonly id?: string;
  readonly store?: string;
  readonly timestampMs?: number;
  readonly transferredFrom?: readonly string[];
  readonly transferredTo: readonly string[];
}) {
  return {
    ...(input.environment === undefined
      ? { environment: "SANDBOX" }
      : input.environment
        ? { environment: input.environment }
        : {}),
    event_timestamp_ms: input.timestampMs ?? Date.now(),
    id: input.id ?? crypto.randomUUID(),
    ...(input.store ? { store: input.store } : {}),
    transferred_from: [...(input.transferredFrom ?? [crypto.randomUUID()])],
    transferred_to: [...input.transferredTo],
    type: "TRANSFER" as const,
  };
}

export async function readWebhookEventOutcome(
  eventId: string,
): Promise<string | undefined> {
  const [audit] = await db
    .select({ outcome: revenuecatWebhookEvents.outcome })
    .from(revenuecatWebhookEvents)
    .where(eq(revenuecatWebhookEvents.eventId, eventId));
  return audit?.outcome;
}

export function readTransferBillingSnapshot(organizationId: string) {
  return db
    .select({
      currentPeriodEndsAt: organizationBilling.currentPeriodEndsAt,
      nativeRestoreClaimedAt: organizationBilling.nativeRestoreClaimedAt,
      nativeRestoreUserId: organizationBilling.nativeRestoreUserId,
      provider: organizationBilling.provider,
      providerCustomerId: organizationBilling.providerCustomerId,
      providerProductId: organizationBilling.providerProductId,
      providerSubscriptionId: organizationBilling.providerSubscriptionId,
      status: organizationBilling.status,
      trialEndsAt: organizationBilling.trialEndsAt,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
}
