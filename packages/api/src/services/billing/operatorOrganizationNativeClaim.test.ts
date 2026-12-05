import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  operatorOrganization,
  organizationBilling,
  revenuecatWebhookEvents,
  users,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import {
  createOrganizationRequestBody,
  submitCreateOrganization,
} from "../../../test/helpers/api";
import { authenticate } from "../../../test/helpers/authenticate";
import { registerUser } from "../../../test/helpers/registerUser";
import { testOperatorOrganization } from "../../../test/helpers/rootOperator";
import { runClaimNativeSubscriptionWorkflow } from "../../workflows/billing/nativeSubscriptionClaim";
import { OPERATOR_ORGANIZATION_BILLING_REASON } from "../../workflows/billing/operatorOrganizationBilling";
import { OrganizationManagerError } from "../../workflows/organizations/errors";
import { getDefaultApiServiceRuntime } from "../runtime";
import { claimNativeOrganizationSubscription } from "./organizationBilling";
import { processRevenueCatWebhook } from "./revenuecatWebhook";

const ENV = {
  REVENUECAT_ALLOW_SANDBOX_EVENTS: "true",
  REVENUECAT_PROJECT_ID: "proj_1",
  REVENUECAT_V2_SECRET_KEY: "sk_test",
} as NodeJS.ProcessEnv;

function readBillingSnapshot(organizationId: string) {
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

function providerFetch(subscriptionId: string) {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/products/prod_team_5")) {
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
          status: "active",
          store: "play_store",
          store_subscription_identifier: subscriptionId,
        },
      ],
    });
  }) as typeof fetch;
}

async function expectOperatorBillingRefusal(
  work: Promise<unknown>,
): Promise<void> {
  try {
    await work;
    throw new Error("Expected operator organization refusal");
  } catch (error) {
    expect(error).toBeInstanceOf(OrganizationManagerError);
    if (!(error instanceof OrganizationManagerError)) {
      throw error;
    }
    expect(error.status).toBe(409);
    expect(error.message).toBe(OPERATOR_ORGANIZATION_BILLING_REASON);
  }
}

test("restore claim into a designated restore organization is refused with the operator reason", async () => {
  const designated = await testOperatorOrganization();
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const restore = {
    ...(await createOrganizationRequestBody(owner)),
    nativeSubscriptionRestore: true as const,
  };
  expect((await submitCreateOrganization(owner, restore)).status).toBe(200);

  try {
    await db
      .update(operatorOrganization)
      .set({ organizationId: restore.organizationId });
    await db
      .update(organizationBilling)
      .set({ currentPeriodEndsAt: null, status: "active", trialEndsAt: null })
      .where(eq(organizationBilling.organizationId, restore.organizationId));

    const before = await readBillingSnapshot(restore.organizationId);
    const runtime = getDefaultApiServiceRuntime();
    let providerCalls = 0;
    const countingFetch = ((
      input: RequestInfo | URL,
      init?: Parameters<typeof fetch>[1],
    ) => {
      providerCalls += 1;
      return providerFetch(`GPA.${crypto.randomUUID()}`)(input, init);
    }) as typeof fetch;

    await expectOperatorBillingRefusal(
      claimNativeOrganizationSubscription(
        runtime,
        restore.organizationId,
        owner.userId,
        "play_store",
        { env: ENV, fetchImpl: countingFetch },
      ),
    );
    expect(providerCalls).toBe(0);

    // Also prove the transactional claim workflow refuses directly even if
    // designation raced after pre-authorization.
    const eventId = `native-claim:${crypto.randomUUID()}`;
    await expectOperatorBillingRefusal(
      runClaimNativeSubscriptionWorkflow({
        appUserId: owner.userId,
        auditEvent: { eventId, eventTimestamp: new Date() },
        db,
        organizationId: restore.organizationId,
        recordAlreadyOwnedAudit: false,
        requireRestoreIntent: true,
        requireSessionAccess: true,
        sourceId: eventId,
        subscription: {
          currentPeriodEndsAt: new Date("2030-02-01T00:00:00Z"),
          currentPeriodStartsAt: new Date("2030-01-01T00:00:00Z"),
          productId: "sync_team_5_monthly:monthly",
          store: "play_store",
          subscriptionId: `GPA.${crypto.randomUUID()}`,
        },
      }),
    );

    expect(await readBillingSnapshot(restore.organizationId)).toEqual(before);
  } finally {
    await db
      .update(operatorOrganization)
      .set({ organizationId: designated.organizationId });
    await db
      .update(organizationBilling)
      .set({ status: "local" })
      .where(eq(organizationBilling.organizationId, restore.organizationId));
  }
});

test("TRANSFER webhook targeting the operator organization is ignored with the operator reason", async () => {
  const { admin, organizationId } = await testOperatorOrganization();
  const previousUser = createTestUser();
  await registerUser(previousUser);
  const [registeredPrevious] = await db
    .select({ organizationId: users.defaultOrganizationId })
    .from(users)
    .where(eq(users.id, previousUser.userId));
  invariant(registeredPrevious, "expected registered previous user");

  const subscriptionId = `GPA.operator-transfer-${crypto.randomUUID()}`;
  await db
    .update(organizationBilling)
    .set({
      provider: "revenuecat",
      providerCustomerId: previousUser.userId,
      providerProductId: "sync_team_5_monthly:monthly",
      providerSubscriptionId: subscriptionId,
      seatCount: 5,
      status: "active",
    })
    .where(
      eq(organizationBilling.organizationId, registeredPrevious.organizationId),
    );

  const operatorBefore = await readBillingSnapshot(organizationId);
  const previousBefore = await readBillingSnapshot(
    registeredPrevious.organizationId,
  );
  const event = {
    environment: "SANDBOX",
    event_timestamp_ms: Date.now(),
    id: crypto.randomUUID(),
    store: "PLAY_STORE",
    transferred_from: [previousUser.userId],
    transferred_to: [admin.userId],
    type: "TRANSFER" as const,
  };
  const runtime = getDefaultApiServiceRuntime();
  const deps = { env: ENV, fetchImpl: providerFetch(subscriptionId) };

  expect(await processRevenueCatWebhook(runtime, event, deps)).toEqual({
    reason: OPERATOR_ORGANIZATION_BILLING_REASON,
    status: "ignored",
  });
  expect(
    await db
      .select({
        appUserId: revenuecatWebhookEvents.appUserId,
        eventType: revenuecatWebhookEvents.eventType,
        organizationId: revenuecatWebhookEvents.organizationId,
        outcome: revenuecatWebhookEvents.outcome,
      })
      .from(revenuecatWebhookEvents)
      .where(eq(revenuecatWebhookEvents.eventId, event.id)),
  ).toEqual([
    {
      appUserId: admin.userId,
      eventType: "TRANSFER",
      organizationId,
      outcome: "ignored",
    },
  ]);
  expect(await processRevenueCatWebhook(runtime, event, deps)).toEqual({
    status: "duplicate",
  });
  expect(await readBillingSnapshot(organizationId)).toEqual(operatorBefore);
  expect(await readBillingSnapshot(registeredPrevious.organizationId)).toEqual(
    previousBefore,
  );
});
