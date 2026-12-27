/**
 * Account-deletion Stripe cleanup: retires open Checkout Sessions, voids
 * unpaid incomplete inline subscriptions, and cancels any live personal-org
 * subscription — including a subscription paid moments ago before Stripe's
 * webhook updated our local billing row.
 */

import { z } from "zod";
import {
  providerStringSchema,
  readProviderField,
  readStripeReferenceId,
  stripeReferenceSchema,
} from "./providerPayloadSchema";
import { LIVE_SUBSCRIPTION_STATUSES } from "./stripeApi";
import {
  expireCheckoutSession,
  listCustomerStripeObjects,
  voidUnpaidInvoice,
} from "./stripeCheckoutVoid";
import {
  resolveDeps,
  type StripeApiDeps,
  StripeApiError,
  stripeRequest,
} from "./stripeHttp";
import { cancelSubscriptionAtPeriodEnd } from "./stripeSubscriptionManagement";

const SETTLING_SESSION_MS = 50 * 60 * 1_000;

const checkoutSessionSchema = z.looseObject({
  created: z.number(),
  id: providerStringSchema,
  payment_status: providerStringSchema.optional(),
  status: providerStringSchema,
  subscription: stripeReferenceSchema.optional(),
});

const subscriptionItemSchema = z.looseObject({
  id: providerStringSchema,
  latest_invoice: stripeReferenceSchema.optional(),
  metadata: z
    .looseObject({
      orgId: providerStringSchema.optional(),
    })
    .optional(),
  status: providerStringSchema,
});

type ParsedCheckoutSession = z.infer<typeof checkoutSessionSchema>;
type ParsedSubscriptionItem = z.infer<typeof subscriptionItemSchema>;

async function inspectStripeObject<T>(input: {
  readonly deps: StripeApiDeps;
  readonly operation: string;
  readonly path: string;
  readonly schema: z.ZodType<T>;
}): Promise<T> {
  const { fetchImpl, secretKey } = resolveDeps(input.deps);
  if (!secretKey) {
    throw new StripeApiError(`${input.operation} (unconfigured)`, 502);
  }
  const raw = await stripeRequest({
    fetchImpl,
    method: "GET",
    operation: input.operation,
    path: input.path,
    secretKey,
  });
  const parsed = readProviderField(input.schema, raw);
  if (!parsed) {
    throw new StripeApiError(`${input.operation} (unreadable)`, 502);
  }
  return parsed;
}

function inspectSubscription(
  subscriptionId: string,
  deps: StripeApiDeps,
): Promise<ParsedSubscriptionItem> {
  return inspectStripeObject({
    deps,
    operation: "subscription inspect",
    path: `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`,
    schema: subscriptionItemSchema,
  });
}

function inspectCheckoutSession(
  sessionId: string,
  deps: StripeApiDeps,
): Promise<ParsedCheckoutSession> {
  return inspectStripeObject({
    deps,
    operation: "checkout session inspect",
    path: `/v1/checkout/sessions/${encodeURIComponent(sessionId)}`,
    schema: checkoutSessionSchema,
  });
}

function isSettlingCompletedSession(
  session: ParsedCheckoutSession,
  now: Date,
): boolean {
  return (
    now.getTime() - session.created * 1_000 < SETTLING_SESSION_MS &&
    session.payment_status !== "no_payment_required"
  );
}

async function retireSingleCheckoutSession(
  session: ParsedCheckoutSession,
  deps: StripeApiDeps,
): Promise<ParsedCheckoutSession | null> {
  if (session.status === "complete") {
    return session;
  }
  if (session.status !== "open") {
    return null;
  }
  if (await expireCheckoutSession(session.id, deps)) {
    return null;
  }
  const refreshed = await inspectCheckoutSession(session.id, deps);
  if (refreshed.status === "complete") {
    return refreshed;
  }
  if (refreshed.status === "expired") {
    return null;
  }
  throw new StripeApiError("checkout session could not be retired", 502);
}

async function retireCustomerCheckoutSessions(input: {
  readonly customerId: string;
  readonly deps: StripeApiDeps;
  readonly now: Date;
}): Promise<{
  readonly completedSubscriptionIds: ReadonlySet<string>;
  readonly hasSettlingCompletedSession: boolean;
}> {
  const sessions = await listCustomerStripeObjects(
    `/v1/checkout/sessions?customer=${encodeURIComponent(input.customerId)}`,
    "checkout session list",
    input.deps,
  );
  if (!sessions) {
    throw new StripeApiError("checkout session list (unreadable)", 502);
  }

  const completedSubscriptionIds = new Set<string>();
  let hasSettlingCompletedSession = false;

  for (const raw of sessions) {
    const session = readProviderField(checkoutSessionSchema, raw);
    if (!session) {
      throw new StripeApiError("checkout session list (unreadable item)", 502);
    }
    const completed = await retireSingleCheckoutSession(session, input.deps);
    if (!completed) {
      continue;
    }
    const subscriptionId = readStripeReferenceId(completed.subscription);
    if (subscriptionId) {
      completedSubscriptionIds.add(subscriptionId);
    }
    if (isSettlingCompletedSession(completed, input.now)) {
      hasSettlingCompletedSession = true;
    }
  }

  return { completedSubscriptionIds, hasSettlingCompletedSession };
}

async function cancelIfLiveForOrganization(input: {
  readonly cancelledSubscriptionIds: Set<string>;
  readonly deps: StripeApiDeps;
  readonly organizationId: string;
  readonly subscription: ParsedSubscriptionItem;
}): Promise<void> {
  if (
    input.subscription.metadata?.orgId !== input.organizationId ||
    !LIVE_SUBSCRIPTION_STATUSES.has(input.subscription.status)
  ) {
    return;
  }
  await cancelSubscriptionAtPeriodEnd(input.subscription.id, input.deps);
  input.cancelledSubscriptionIds.add(input.subscription.id);
}

async function voidIncompleteSubscriptionOrCancel(input: {
  readonly cancelledSubscriptionIds: Set<string>;
  readonly deps: StripeApiDeps;
  readonly organizationId: string;
  readonly subscription: ParsedSubscriptionItem;
}): Promise<void> {
  const invoiceId = readStripeReferenceId(input.subscription.latest_invoice);
  if (!invoiceId) {
    throw new StripeApiError("incomplete subscription missing invoice", 502);
  }
  if (await voidUnpaidInvoice(invoiceId, input.deps)) {
    return;
  }
  const refreshed = await inspectSubscription(
    input.subscription.id,
    input.deps,
  );
  if (LIVE_SUBSCRIPTION_STATUSES.has(refreshed.status)) {
    await cancelIfLiveForOrganization({
      cancelledSubscriptionIds: input.cancelledSubscriptionIds,
      deps: input.deps,
      organizationId: input.organizationId,
      subscription: refreshed,
    });
    return;
  }
  if (
    refreshed.status !== "incomplete_expired" &&
    refreshed.status !== "canceled"
  ) {
    throw new StripeApiError(
      "incomplete subscription invoice could not be voided",
      502,
    );
  }
}

async function handleCustomerSubscription(input: {
  readonly cancelledSubscriptionIds: Set<string>;
  readonly deps: StripeApiDeps;
  readonly organizationId: string;
  readonly raw: unknown;
}): Promise<void> {
  const subscription = readProviderField(subscriptionItemSchema, input.raw);
  if (!subscription) {
    throw new StripeApiError("subscription list (unreadable item)", 502);
  }
  if (
    subscription.metadata?.orgId &&
    subscription.metadata.orgId !== input.organizationId
  ) {
    return;
  }
  if (LIVE_SUBSCRIPTION_STATUSES.has(subscription.status)) {
    await cancelIfLiveForOrganization({
      cancelledSubscriptionIds: input.cancelledSubscriptionIds,
      deps: input.deps,
      organizationId: input.organizationId,
      subscription,
    });
    return;
  }
  if (subscription.status === "incomplete") {
    await voidIncompleteSubscriptionOrCancel({
      cancelledSubscriptionIds: input.cancelledSubscriptionIds,
      deps: input.deps,
      organizationId: input.organizationId,
      subscription,
    });
  }
}

/**
 * Retires every unpaid checkout on `customerId` and cancels any live Stripe
 * subscription belonging to `organizationId` before the account is tombstoned.
 */
export async function retireCustomerCheckoutsAndCancelOrgSubscriptions(
  input: {
    readonly customerId: string;
    readonly now: Date;
    readonly organizationId: string;
  },
  deps: StripeApiDeps = {},
): Promise<{ readonly cancelledSubscription: boolean }> {
  const { completedSubscriptionIds, hasSettlingCompletedSession } =
    await retireCustomerCheckoutSessions({
      customerId: input.customerId,
      deps,
      now: input.now,
    });

  const subscriptions = await listCustomerStripeObjects(
    `/v1/subscriptions?customer=${encodeURIComponent(input.customerId)}&status=all`,
    "subscription list",
    deps,
  );
  if (!subscriptions) {
    throw new StripeApiError("subscription list (unreadable)", 502);
  }

  const cancelledSubscriptionIds = new Set<string>();
  for (const raw of subscriptions) {
    await handleCustomerSubscription({
      cancelledSubscriptionIds,
      deps,
      organizationId: input.organizationId,
      raw,
    });
  }

  for (const subscriptionId of completedSubscriptionIds) {
    if (cancelledSubscriptionIds.has(subscriptionId)) {
      continue;
    }
    const subscription = await inspectSubscription(subscriptionId, deps);
    await cancelIfLiveForOrganization({
      cancelledSubscriptionIds,
      deps,
      organizationId: input.organizationId,
      subscription,
    });
  }

  if (hasSettlingCompletedSession && cancelledSubscriptionIds.size === 0) {
    throw new StripeApiError("completed checkout session still settling", 502);
  }

  return { cancelledSubscription: cancelledSubscriptionIds.size > 0 };
}
