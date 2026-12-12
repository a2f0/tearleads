import { expect, spyOn } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  revenuecatWebhookEvents,
  users,
} from "@tearleads/api-shared/schema";
import { toFingerprint } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import type { RevenueCatWebhookEvent } from "@tearleads/validators/request";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { routeApp } from "../../src/routeApp";
import { runGetOrganizationBillingWorkflow } from "../../src/workflows/billing/organizationBilling";
import { runRevenueCatWebhookWorkflow } from "../../src/workflows/billing/revenuecatWebhook";
import { addMemberGroupUser, addMemberGroupUsers } from "./organizationMember";
import { registerAndAuthenticateWithOrganization } from "./registerUser";
import { seedGenesisUserDeviceState } from "./userDeviceStateFixtures";

export const REVENUECAT_WEBHOOK_SECRET = "Bearer test-revenuecat-secret";
export const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

interface WebhookEventInput {
  appUserId: string;
  currency?: string | null;
  entitlementIds?: string[];
  eventId?: string;
  eventTimestampMs?: number;
  environment?: string | null;
  expirationAtMs?: number | null;
  originalTransactionId?: string | null;
  organizationId: string;
  productId?: string | null;
  periodType?: string | null;
  priceInPurchasedCurrency?: number | null;
  purchasedAtMs?: number | null;
  store?: string;
  transactionId?: string | null;
  type: string;
}

export async function addEffectiveOrganizationMember(input: {
  readonly actor: TestUser;
  readonly organizationId: string;
  readonly userId: string;
}): Promise<void> {
  await addMemberGroupUser({
    actor: input.actor,
    memberUserId: input.userId,
    organizationId: input.organizationId,
  });
}

export async function addSyntheticEffectiveOrganizationMembers(input: {
  readonly actor: TestUser;
  readonly count: number;
  readonly organizationId: string;
}): Promise<void> {
  const members = await Promise.all(
    Array.from({ length: input.count }, async () => {
      const member = createTestUser();
      member.userId = crypto.randomUUID();
      member.fingerprint = await toFingerprint(member.signing.signingPublicKey);
      return member;
    }),
  );
  await db.insert(users).values(
    await Promise.all(
      members.map(async (member) => ({
        id: member.userId,
        fingerprint: member.fingerprint,
        signingPublicKey: bytesToBase64(member.signing.signingPublicKey),
        encapsulationPublicKey: bytesToBase64(member.kem.publicKey),
        encapsulationKeyFingerprint: await toFingerprint(member.kem.publicKey),
        defaultOrganizationId: input.organizationId,
      })),
    ),
  );
  await Promise.all(
    members.map((member) =>
      seedGenesisUserDeviceState({
        device: member.device,
        encapsulationPublicKey: member.kem.publicKey,
        signingPrivateKey: member.signing.signingPrivateKey,
        signingPublicKey: member.signing.signingPublicKey,
        userId: member.userId,
        userKeyEpochSecret: member.userKeyEpochSecret,
      }),
    ),
  );
  await addMemberGroupUsers({
    actor: input.actor,
    memberUserIds: members.map((member) => member.userId),
    organizationId: input.organizationId,
  });
}

export function addSyntheticMember(
  actor: TestUser,
  organizationId: string,
): Promise<void> {
  return addSyntheticEffectiveOrganizationMembers({
    actor,
    count: 1,
    organizationId,
  });
}

export function revenuecatWebhookBody(input: WebhookEventInput): string {
  return JSON.stringify({
    api_version: "1.0",
    event: {
      app_user_id: input.appUserId,
      currency: input.currency,
      entitlement_ids: input.entitlementIds ?? ["sync"],
      event_timestamp_ms: input.eventTimestampMs ?? Date.now(),
      environment: input.environment,
      expiration_at_ms:
        input.expirationAtMs === undefined
          ? Date.now() + THIRTY_DAYS_MS
          : input.expirationAtMs,
      id: input.eventId ?? crypto.randomUUID(),
      original_transaction_id:
        input.originalTransactionId === undefined
          ? `native-${input.organizationId}`
          : input.originalTransactionId,
      product_id: input.productId ?? "sync_solo_monthly",
      period_type: input.periodType,
      price_in_purchased_currency: input.priceInPurchasedCurrency,
      purchased_at_ms: input.purchasedAtMs,
      store: input.store ?? "APP_STORE",
      subscriber_attributes: { orgId: { value: input.organizationId } },
      transaction_id: input.transactionId,
      type: input.type,
    },
  });
}

export async function postRevenueCatWebhook(
  body: string,
  authorization: string | null = REVENUECAT_WEBHOOK_SECRET,
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(authorization !== null ? { Authorization: authorization } : {}),
  };
  return routeApp.request("/billing/revenuecat/webhook", {
    body,
    headers,
    method: "POST",
  });
}

export async function readOrganizationBilling(organizationId: string) {
  const [row] = await db
    .select({
      currentPeriodEndsAt: organizationBilling.currentPeriodEndsAt,
      currentPeriodStartsAt: organizationBilling.currentPeriodStartsAt,
      disabledAt: organizationBilling.disabledAt,
      entitlementId: organizationBilling.entitlementId,
      provider: organizationBilling.provider,
      providerCustomerId: organizationBilling.providerCustomerId,
      providerProductId: organizationBilling.providerProductId,
      providerSubscriptionId: organizationBilling.providerSubscriptionId,
      providerTransactionId: organizationBilling.providerTransactionId,
      purgeAfter: organizationBilling.purgeAfter,
      seatCount: organizationBilling.seatCount,
      status: organizationBilling.status,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
  invariant(row, "expected billing row");
  return row;
}

type RevenueCatWorkflowDeps = Parameters<
  typeof runRevenueCatWebhookWorkflow
>[3];

/**
 * A one-period purchase of `fields.product_id` for `organizationId`, made by
 * `appUserId` at `at` and delivered straight to the workflow.
 */
export function revenuecatPurchaseEvent(
  owner: {
    readonly appUserId: string;
    readonly at: number;
    readonly organizationId: string;
  },
  fields: Partial<RevenueCatWebhookEvent>,
): RevenueCatWebhookEvent {
  return {
    app_user_id: owner.appUserId,
    event_timestamp_ms: owner.at,
    expiration_at_ms: owner.at + THIRTY_DAYS_MS,
    id: crypto.randomUUID(),
    purchased_at_ms: owner.at,
    subscriber_attributes: { orgId: { value: owner.organizationId } },
    type: "INITIAL_PURCHASE",
    ...fields,
  };
}

/** A later event on `event`'s subscription: a fresh id at `at`, with `fields`. */
export function laterRevenueCatEvent(
  event: RevenueCatWebhookEvent,
  at: number,
  fields: Partial<RevenueCatWebhookEvent> = {},
): RevenueCatWebhookEvent {
  return {
    ...event,
    event_timestamp_ms: at,
    id: crypto.randomUUID(),
    ...fields,
  };
}

/** Expects the workflow to apply `event` to `organizationId`. */
export async function expectRevenueCatApplied(
  event: RevenueCatWebhookEvent,
  organizationId: string,
  deps?: RevenueCatWorkflowDeps,
): Promise<void> {
  expect(
    await runRevenueCatWebhookWorkflow(db, event, undefined, deps),
  ).toMatchObject({ organizationId, status: "applied" });
}

/** Registers a buyer's organization and applies its initial purchase. */
export async function applyInitialRevenueCatPurchase(
  fields: Partial<RevenueCatWebhookEvent>,
): Promise<{
  readonly admin: TestUser;
  readonly initial: RevenueCatWebhookEvent;
  readonly now: number;
  readonly organizationId: string;
}> {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  const now = Date.now();
  const initial = revenuecatPurchaseEvent(
    { appUserId: admin.userId, at: now, organizationId },
    fields,
  );
  await expectRevenueCatApplied(initial, organizationId);
  return { admin, initial, now, organizationId };
}

function muteConsoleError() {
  return spyOn(console, "error").mockImplementation(() => undefined);
}

/** Runs `body` with `console.error` muted, handing it the spy. */
export async function withMutedConsoleError<T>(
  body: (errorSpy: ReturnType<typeof muteConsoleError>) => Promise<T>,
): Promise<T> {
  const errorSpy = muteConsoleError();
  try {
    return await body(errorSpy);
  } finally {
    errorSpy.mockRestore();
  }
}

/** Expects `event` to be refused for retry without recording its delivery. */
export async function expectUnclaimedRetry(
  event: RevenueCatWebhookEvent,
  reason: string,
  deps?: RevenueCatWorkflowDeps,
): Promise<void> {
  await withMutedConsoleError(async () => {
    expect(
      await runRevenueCatWebhookWorkflow(db, event, undefined, deps),
    ).toEqual({ reason, status: "retry" });
  });
  const [claim] = await db
    .select({ id: revenuecatWebhookEvents.id })
    .from(revenuecatWebhookEvents)
    .where(eq(revenuecatWebhookEvents.eventId, event.id));
  expect(claim).toBeUndefined();
}

/** The seat count of the organization's scheduled native product change. */
export async function readPendingSeatCount(
  organizationId: string,
  userId: string,
): Promise<number | null> {
  return (await runGetOrganizationBillingWorkflow(db, organizationId, userId))
    .pendingSeatCount;
}

/** A one-period Play Store `sync` purchase on `subscriptionId` at `eventTimestamp`. */
export function nativePlayEvent(input: {
  readonly appUserId: string;
  readonly eventTimestamp: number;
  readonly organizationId: string;
  readonly productId?: string;
  readonly subscriptionId: string;
  readonly type?: RevenueCatWebhookEvent["type"];
}): RevenueCatWebhookEvent {
  return revenuecatPurchaseEvent(
    {
      appUserId: input.appUserId,
      at: input.eventTimestamp,
      organizationId: input.organizationId,
    },
    {
      entitlement_ids: ["sync"],
      original_transaction_id: input.subscriptionId,
      product_id: input.productId ?? "sync_solo_monthly",
      store: "PLAY_STORE",
      type: input.type ?? "INITIAL_PURCHASE",
    },
  );
}
