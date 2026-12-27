import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  blobStages,
  organizationBilling,
  organizationBillingSeatAssignments,
  organizationBillingStripeSeats,
  organizationRosterEntries,
  users,
} from "@tearleads/api-shared/schema";
import type { TestUser } from "@tearleads/test-utils";
import {
  ACCOUNT_DELETE_ERROR_CODES,
  type AccountDeletionStatusResponse,
} from "@tearleads/validators/response";
import { and, eq, isNull } from "drizzle-orm";
import {
  destroyUserSession,
  listUserSessions,
  requireAuth,
} from "../../../src/middleware/session";
import { routeApp } from "../../../src/routeApp";
import { createAccountDeletionRoute } from "../../../src/routes/auth/accountDeletion";
import type { AccountDeletionServiceDeps } from "../../../src/services/auth/accountDeletion";
import { getDefaultApiServiceRuntime } from "../../../src/services/runtime";
import { storageKeyForBlobStage } from "../../../src/workflows/blobs/storageKeys";
import {
  createOrganizationRequestBody,
  submitCreateOrganization,
} from "../api/submitCreateOrganization";

export const ACCOUNT_DELETE_TEST_CLIENT_IP = "203.0.113.77";

export const STRIPE_TEST_ENV = {
  STRIPE_SECRET_KEY: "sk_test",
  STRIPE_SYNC_SOLO_PRICE_ID: "price_sync",
  STRIPE_SYNC_TEAM_5_PRICE_ID: "price_team_5",
  STRIPE_SYNC_TEAM_10_PRICE_ID: "price_team_10",
};

export function createStripeAccountDeletionRoute(
  deps: AccountDeletionServiceDeps,
) {
  return createAccountDeletionRoute({
    deps,
    requireAuth,
    runtime: getDefaultApiServiceRuntime(),
    sessions: { destroyUserSession, listUserSessions },
  });
}

export async function readRosterEntryStatus(
  organizationId: string,
  userId: string,
): Promise<string | undefined> {
  const [row] = await db
    .select({ status: organizationRosterEntries.status })
    .from(organizationRosterEntries)
    .where(
      and(
        eq(organizationRosterEntries.organizationId, organizationId),
        eq(organizationRosterEntries.userId, userId),
      ),
    );
  return row?.status;
}

export async function readUserDeletedAt(userId: string): Promise<Date | null> {
  const [row] = await db
    .select({ deletedAt: users.deletedAt })
    .from(users)
    .where(eq(users.id, userId));
  return row?.deletedAt ?? null;
}

export async function expectStripeOutageFailsClosed(input: {
  readonly token: string | undefined;
  readonly userId: string;
}): Promise<void> {
  const failingApp = createStripeAccountDeletionRoute({
    stripe: {
      env: STRIPE_TEST_ENV,
      fetchImpl: (async () =>
        new Response("stripe outage", {
          status: 500,
        })) as unknown as typeof fetch,
    },
  });
  const failedRes = await submitDeleteAccount(input.token, {}, failingApp);
  expect(failedRes.status).toBe(502);
  expect(await failedRes.json()).toMatchObject({
    code: ACCOUNT_DELETE_ERROR_CODES.stripeCancellationFailed,
  });
  expect(await readUserDeletedAt(input.userId)).toBeNull();
  expect(
    (
      await routeApp.request("/auth/sessions", {
        headers: { Authorization: `Bearer ${input.token}` },
      })
    ).status,
  ).toBe(200);
}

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
  app: { request: typeof routeApp.request } = routeApp,
): Promise<AccountDeletionStatusResponse> {
  const response = await app.request("/auth/account/deletion-status", {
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

export async function seedMultipartBlobStage(input: {
  readonly byteLength?: number;
  readonly organizationId: string;
  readonly ownerUserId: string;
  readonly sha256?: string;
}): Promise<{
  readonly stageId: string;
  readonly storageKey: string;
  readonly uploadId: string;
}> {
  const stageId = crypto.randomUUID();
  const storageKey = storageKeyForBlobStage(input.organizationId, stageId);
  const { blobObjectStore } = getDefaultApiServiceRuntime();
  const { uploadId } = await blobObjectStore.createMultipartUpload({
    key: storageKey,
  });
  await db.insert(blobStages).values({
    byteLength: input.byteLength ?? 1024,
    expiresAt: new Date(Date.now() + 3600_000),
    id: stageId,
    organizationId: input.organizationId,
    ownerUserId: input.ownerUserId,
    sha256: input.sha256 ?? "b".repeat(64),
    storageKey,
    uploadId,
  });
  return { stageId, storageKey, uploadId };
}

export async function countOpenBillingSeats(
  organizationId: string,
  userId: string,
): Promise<number> {
  const rows = await db
    .select({ id: organizationBillingSeatAssignments.id })
    .from(organizationBillingSeatAssignments)
    .where(
      and(
        eq(organizationBillingSeatAssignments.organizationId, organizationId),
        eq(organizationBillingSeatAssignments.userId, userId),
        isNull(organizationBillingSeatAssignments.releasedAt),
      ),
    );
  return rows.length;
}

export async function seedPendingStripeCheckoutAttempt(input: {
  readonly attemptId: string;
  readonly now?: Date;
  readonly organizationId: string;
  readonly userId: string;
}): Promise<Date> {
  const now = input.now ?? new Date();
  await db
    .update(organizationBilling)
    .set({
      checkoutAttemptExpiresAt: new Date(now.getTime() + 30 * 60 * 1000),
      checkoutAttemptId: input.attemptId,
      checkoutAttemptMode: "hosted",
      checkoutAttemptSeatQuantity: 1,
      checkoutAttemptStartedAt: now,
      checkoutAttemptUserId: input.userId,
      provider: null,
      providerCustomerId: null,
      providerProductId: null,
      status: "trialing",
    })
    .where(eq(organizationBilling.organizationId, input.organizationId));
  return now;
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
