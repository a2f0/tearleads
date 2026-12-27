import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingStripeSeats,
} from "@tearleads/api-shared/schema";
import type { TestUser } from "@tearleads/test-utils";
import type { AccountDeletionStatusResponse } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { routeApp } from "../../../src/routeApp";
import {
  createOrganizationRequestBody,
  submitCreateOrganization,
} from "../api/submitCreateOrganization";

export const ACCOUNT_DELETE_TEST_CLIENT_IP = "203.0.113.77";

export async function createSharedOrganizationForAccountDeletion(
  owner: TestUser,
  options: { readonly activateBilling?: boolean } = {},
): Promise<string> {
  const organizationId = crypto.randomUUID();
  const body = await createOrganizationRequestBody(owner, { organizationId });
  const response = await submitCreateOrganization(owner, body);
  expect(response.status).toBe(200);
  if (options.activateBilling) {
    const startTrial = await routeApp.request(
      `/organizations/${organizationId}/billing/trial`,
      {
        headers: { Authorization: `Bearer ${owner.token}` },
        method: "POST",
      },
    );
    expect(startTrial.status).toBe(200);
  }
  return organizationId;
}

export async function fetchDeletionStatus(
  token: string | undefined,
): Promise<AccountDeletionStatusResponse> {
  const response = await routeApp.request("/auth/account/deletion-status", {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(response.status).toBe(200);
  return (await response.json()) as AccountDeletionStatusResponse;
}

export function submitDeleteAccount(
  token: string | undefined,
  body: Record<string, unknown> = {},
  app: { request: typeof routeApp.request } = routeApp,
): Promise<Response> {
  return Promise.resolve(
    app.request("/auth/account", {
      body: JSON.stringify(body),
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "x-forwarded-for": ACCOUNT_DELETE_TEST_CLIENT_IP,
      },
      method: "DELETE",
    }),
  );
}

export async function seedStripePersonalBilling(input: {
  readonly currentPeriodEndsAt: Date;
  readonly organizationId: string;
  readonly userId: string;
}): Promise<{
  readonly customerId: string;
  readonly itemId: string;
  readonly subscriptionId: string;
}> {
  await db
    .update(organizationBilling)
    .set({
      currentPeriodEndsAt: input.currentPeriodEndsAt,
      provider: "revenuecat",
      providerCustomerId: input.userId,
      providerProductId: "price_sync",
      status: "active",
    })
    .where(eq(organizationBilling.organizationId, input.organizationId));
  const customerId = `cus_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const subscriptionId = `sub_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const itemId = `si_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  await db
    .insert(organizationBillingStripeSeats)
    .values({
      customerId,
      organizationId: input.organizationId,
      priceId: "price_sync",
      subscriptionId,
      subscriptionItemId: itemId,
    })
    .onConflictDoUpdate({
      set: {
        customerId,
        priceId: "price_sync",
        subscriptionId,
        subscriptionItemId: itemId,
      },
      target: organizationBillingStripeSeats.organizationId,
    });
  return { customerId, itemId, subscriptionId };
}
