import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  operatorOrganization,
  revenuecatWebhookEvents,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import {
  createOrganizationRequestBody,
  submitCreateOrganization,
} from "../../../test/helpers/api";
import { testOperatorOrganization } from "../../../test/helpers/auth/rootOperator";
import { authenticate } from "../../../test/helpers/authenticate";
import { updateOrganizationBillingRow } from "../../../test/helpers/billing/billingRouteFixtures";
import {
  createTransferEvent,
  playStoreTransferFetch,
  REVENUECAT_TRANSFER_ENV,
  readTransferBillingSnapshot,
  registerPersonalOrganization,
  seedActiveNativeBillingRow,
} from "../../../test/helpers/billing/revenuecatTransferFixtures";
import { registerUser } from "../../../test/helpers/registerUser";
import { runClaimNativeSubscriptionWorkflow } from "../../workflows/billing/nativeSubscriptionClaim";
import { OPERATOR_ORGANIZATION_BILLING_REASON } from "../../workflows/billing/operatorOrganizationBilling";
import { OrganizationManagerError } from "../../workflows/organizations/errors";
import { getDefaultApiServiceRuntime } from "../runtime";
import { claimNativeOrganizationSubscription } from "./organizationBilling";
import { processRevenueCatWebhook } from "./revenuecatWebhook";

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
    await updateOrganizationBillingRow(restore.organizationId, {
      currentPeriodEndsAt: null,
      status: "active",
      trialEndsAt: null,
    });

    const before = await readTransferBillingSnapshot(restore.organizationId);
    const runtime = getDefaultApiServiceRuntime();
    let providerCalls = 0;
    const countingFetch = ((
      input: RequestInfo | URL,
      init?: Parameters<typeof fetch>[1],
    ) => {
      providerCalls += 1;
      return playStoreTransferFetch(`GPA.${crypto.randomUUID()}`)(input, init);
    }) as typeof fetch;

    await expectOperatorBillingRefusal(
      claimNativeOrganizationSubscription(
        runtime,
        restore.organizationId,
        owner.userId,
        "play_store",
        { env: REVENUECAT_TRANSFER_ENV, fetchImpl: countingFetch },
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

    expect(await readTransferBillingSnapshot(restore.organizationId)).toEqual(
      before,
    );
  } finally {
    await db
      .update(operatorOrganization)
      .set({ organizationId: designated.organizationId });
    await updateOrganizationBillingRow(restore.organizationId, {
      status: "local",
    });
  }
});

test("TRANSFER webhook targeting the operator organization is ignored with the operator reason", async () => {
  const { admin, organizationId } = await testOperatorOrganization();
  const previous = await registerPersonalOrganization();

  const subscriptionId = `GPA.operator-transfer-${crypto.randomUUID()}`;
  await seedActiveNativeBillingRow({
    organizationId: previous.organizationId,
    subscriptionId,
    userId: previous.user.userId,
  });

  const operatorBefore = await readTransferBillingSnapshot(organizationId);
  const previousBefore = await readTransferBillingSnapshot(
    previous.organizationId,
  );
  const event = createTransferEvent({
    store: "PLAY_STORE",
    transferredFrom: [previous.user.userId],
    transferredTo: [admin.userId],
  });
  const runtime = getDefaultApiServiceRuntime();
  const deps = {
    env: REVENUECAT_TRANSFER_ENV,
    fetchImpl: playStoreTransferFetch(subscriptionId),
  };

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
  expect(await readTransferBillingSnapshot(organizationId)).toEqual(
    operatorBefore,
  );
  expect(await readTransferBillingSnapshot(previous.organizationId)).toEqual(
    previousBefore,
  );
});
