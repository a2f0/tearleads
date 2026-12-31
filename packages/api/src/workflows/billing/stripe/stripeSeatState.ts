import type {
  ApiDatabase,
  DatabaseSession,
} from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingStripeSeats,
} from "@tearleads/api-shared/schema";
import { and, eq, sql } from "drizzle-orm";
import { organizationSeatPeriodKey } from "../../../billing/organizationBilling";
import { normalizeStripeSeatQuantity } from "../../../billing/stripeSeatQuantity";
import { isOperatorOrganization } from "../operatorOrganizationBilling";
import { hasAppliedStripeExpiration } from "./stripeBindingPolicy";
import { isSameBillingPeriod } from "./stripePeriodMatch";
import { resolveStripeSeatBindingOrder } from "./stripeSeatBindingOrder";

export interface StripeSeatBindingInput {
  readonly billingPeriodEndsAt: Date | null;
  readonly billingPeriodStartsAt: Date | null;
  readonly customerId: string | null;
  readonly organizationId: string;
  readonly priceId: string;
  readonly seatQuantity: number;
  readonly subscriptionId: string;
  readonly subscriptionItemId: string;
}

type StripeSeatBindingOutcome =
  | { readonly status: "accepted" }
  | { readonly status: "retry" }
  | { readonly status: "stale" };

type StripeSeatStateRow = typeof organizationBillingStripeSeats.$inferSelect;

function resolveBindingState(
  billing: {
    readonly seatCount: number;
    readonly seatPeriodKey: string | null;
  },
  current: StripeSeatStateRow | undefined,
  binding: StripeSeatBindingInput,
  bindingPeriodKey: string,
) {
  const bindingQuantity = normalizeStripeSeatQuantity(binding.seatQuantity);
  const sameSubscription = current?.subscriptionId === binding.subscriptionId;
  const sameAppliedPeriod =
    sameSubscription && current?.appliedSeatPeriodKey === bindingPeriodKey;
  const sameDesiredPeriod =
    sameSubscription && current?.desiredSeatPeriodKey === bindingPeriodKey;
  // An extension moves the paid period's end but not its start, so the
  // capacity paid for it stays even though the bound Price may already be a
  // scheduled smaller plan's, and a change in flight keeps its lease.
  const extended = sameSubscription && isExtendedPeriod(current, binding);
  const samePaidPeriod = sameAppliedPeriod || extended;
  const preserveInFlight = (sameAppliedPeriod && sameDesiredPeriod) || extended;
  return {
    appliedPaidCapacity: samePaidPeriod
      ? Math.max(current?.appliedPaidCapacity ?? 0, bindingQuantity)
      : bindingQuantity,
    bindingPeriodKey,
    bindingQuantity,
    desiredPaidCapacity: Math.max(
      bindingQuantity,
      sameDesiredPeriod || extended ? (current?.desiredPaidCapacity ?? 0) : 0,
      billing.seatPeriodKey === bindingPeriodKey ? billing.seatCount : 0,
    ),
    desiredRenewalQuantity: bindingRenewalQuantity(
      sameSubscription ? current : undefined,
      bindingQuantity,
      samePaidPeriod,
    ),
    ...inFlightLease(preserveInFlight ? current : undefined),
  };
}

/**
 * The plan the subscription renews at: an administrator's choice for that
 * subscription (`current`), while a replacement subscription renews at its
 * own Price. It is never paid capacity, since an upgrade is charged before it
 * is granted. A Price raised within the paid period is such a paid upgrade
 * (its webhook arrived first, or its request died before recording it), so
 * the subscription renews at it.
 */
function bindingRenewalQuantity(
  current: StripeSeatStateRow | undefined,
  bindingQuantity: number,
  samePaidPeriod: boolean,
): number {
  if (!current) {
    return bindingQuantity;
  }
  return samePaidPeriod && bindingQuantity > current.appliedPaidCapacity
    ? bindingQuantity
    : normalizeStripeSeatQuantity(current.desiredRenewalQuantity);
}

function isExtendedPeriod(
  current: StripeSeatStateRow | undefined,
  binding: StripeSeatBindingInput,
): boolean {
  return (
    current?.billingPeriodStartsAt != null &&
    binding.billingPeriodStartsAt !== null &&
    current.billingPeriodStartsAt.getTime() ===
      binding.billingPeriodStartsAt.getTime()
  );
}

/** The in-flight operation and lease a binding keeps, or none. */
function inFlightLease(current: StripeSeatStateRow | undefined) {
  return {
    inFlightOperationId: current?.inFlightOperationId ?? null,
    inFlightTargetCapacity: current?.inFlightTargetCapacity ?? null,
    leaseExpiresAt: current?.leaseExpiresAt ?? null,
    leaseId: current?.leaseId ?? null,
  };
}

function paidSeatPeriodKey(binding: StripeSeatBindingInput): string {
  if (
    !binding.billingPeriodStartsAt ||
    !binding.billingPeriodEndsAt ||
    binding.billingPeriodEndsAt <= binding.billingPeriodStartsAt
  ) {
    throw new Error("Stripe subscription has an invalid billing period");
  }
  return organizationSeatPeriodKey({
    currentPeriodEndsAt: binding.billingPeriodEndsAt,
    currentPeriodStartsAt: binding.billingPeriodStartsAt,
    status: "active",
    trialEndsAt: null,
  });
}

function seatPeriodOrder(
  key: string,
): readonly [number, number, number] | null {
  if (key.startsWith("trial:")) {
    const endsAt = Date.parse(key.slice("trial:".length));
    return Number.isFinite(endsAt) ? [0, endsAt, endsAt] : null;
  }
  if (!key.startsWith("paid:")) {
    return null;
  }
  const startsAt = Date.parse(key.slice("paid:".length, "paid:".length + 24));
  const endsAt = Date.parse(key.slice("paid:".length + 25));
  return Number.isFinite(startsAt) && Number.isFinite(endsAt)
    ? [1, startsAt, endsAt]
    : null;
}

/**
 * Whether two keys name the same period: RevenueCat's and Stripe's
 * timestamps for one paid period can differ slightly (stripePeriodMatch.ts).
 */
function seatPeriodIsSame(candidate: string, reference: string): boolean {
  const candidateOrder = seatPeriodOrder(candidate);
  const referenceOrder = seatPeriodOrder(reference);
  if (candidateOrder?.[0] !== 1 || referenceOrder?.[0] !== 1) {
    return candidate === reference;
  }
  return isSameBillingPeriod(new Date(candidateOrder[1]), {
    endsAt: new Date(referenceOrder[2]),
    startsAt: new Date(referenceOrder[1]),
  });
}

function seatPeriodIsOlder(candidate: string, reference: string): boolean {
  const candidateOrder = seatPeriodOrder(candidate);
  const referenceOrder = seatPeriodOrder(reference);
  if (!candidateOrder || !referenceOrder) {
    return false;
  }
  for (const index of [0, 1, 2] as const) {
    if (candidateOrder[index] !== referenceOrder[index]) {
      return candidateOrder[index] < referenceOrder[index];
    }
  }
  return false;
}

/**
 * The period a roster write targets. The local period comes from billing;
 * when Stripe has bound the same period (spelled with its own timestamps)
 * or a newer one, the bound key is kept so the worker compares like with
 * like.
 */
function resolveRosterPeriod(
  current: StripeSeatStateRow | undefined,
  localKey: string,
): {
  readonly desiredSeatPeriodKey: string;
  readonly providerPeriodIsNewer: boolean;
} {
  const boundKey =
    current?.subscriptionId != null ? current.appliedSeatPeriodKey : null;
  if (boundKey === null) {
    return { desiredSeatPeriodKey: localKey, providerPeriodIsNewer: false };
  }
  if (seatPeriodIsSame(localKey, boundKey)) {
    return { desiredSeatPeriodKey: boundKey, providerPeriodIsNewer: false };
  }
  const providerPeriodIsNewer = seatPeriodIsOlder(localKey, boundKey);
  return {
    desiredSeatPeriodKey: providerPeriodIsNewer ? boundKey : localKey,
    providerPeriodIsNewer,
  };
}

/**
 * Coalesces roster changes into one absolute desired Stripe state. The
 * licensed seat count seeds a new row's renewal quantity; an existing row
 * keeps the plan its subscription renews at.
 */
export async function requestOrganizationStripeSeatSync(input: {
  readonly desiredPaidCapacity: number;
  readonly desiredSeatPeriodKey: string;
  readonly executor: DatabaseSession;
  readonly licensedSeatCount: number;
  readonly now: Date;
  readonly organizationId: string;
}): Promise<void> {
  const desiredPaidCapacity = normalizeStripeSeatQuantity(
    input.desiredPaidCapacity,
  );
  const licensedSeatCount = normalizeStripeSeatQuantity(
    input.licensedSeatCount,
  );
  const [current] = await input.executor
    .select()
    .from(organizationBillingStripeSeats)
    .where(
      eq(organizationBillingStripeSeats.organizationId, input.organizationId),
    )
    .limit(1);
  const { desiredSeatPeriodKey, providerPeriodIsNewer } = resolveRosterPeriod(
    current,
    input.desiredSeatPeriodKey,
  );
  // The licensed seat count belongs to the older local period, which may have
  // paid for a larger plan than the renewal Stripe already bound; carrying it
  // into the newer period would prorate the subscription back up.
  const periodPaidCapacity =
    providerPeriodIsNewer && current
      ? Math.max(
          current.appliedPaidCapacity,
          current.desiredSeatPeriodKey === current.appliedSeatPeriodKey
            ? current.desiredPaidCapacity
            : 0,
        )
      : desiredPaidCapacity;
  await input.executor
    .insert(organizationBillingStripeSeats)
    .values({
      desiredPaidCapacity: periodPaidCapacity,
      desiredRenewalQuantity: licensedSeatCount,
      desiredSeatPeriodKey,
      desiredRevision: 1,
      nextAttemptAt: input.now,
      organizationId: input.organizationId,
      updatedAt: input.now,
    })
    .onConflictDoUpdate({
      target: organizationBillingStripeSeats.organizationId,
      // The renewal quantity is the plan an administrator chose to renew at
      // (workflows/billing/stripe/stripePlanChange.ts); roster changes keep it, and
      // only seed it while it is unset.
      set: {
        desiredPaidCapacity: periodPaidCapacity,
        desiredRenewalQuantity: sql`case when ${organizationBillingStripeSeats.desiredRenewalQuantity} < 1 then ${licensedSeatCount} else ${organizationBillingStripeSeats.desiredRenewalQuantity} end`,
        desiredSeatPeriodKey,
        desiredRevision: sql`${organizationBillingStripeSeats.desiredRevision} + 1`,
        nextAttemptAt: input.now,
        updatedAt: input.now,
      },
    });
}

async function persistStripeSeatBinding(input: {
  readonly binding: StripeSeatBindingInput;
  readonly current: StripeSeatStateRow | undefined;
  readonly executor: DatabaseSession;
  readonly now: Date;
  readonly state: ReturnType<typeof resolveBindingState>;
}): Promise<void> {
  const { binding, current, executor, now, state } = input;
  if (!current) {
    await executor.insert(organizationBillingStripeSeats).values({
      ...binding,
      appliedPaidCapacity: state.appliedPaidCapacity,
      desiredPaidCapacity: state.desiredPaidCapacity,
      desiredRenewalQuantity: state.desiredRenewalQuantity,
      desiredRevision: 1,
      desiredSeatPeriodKey: state.bindingPeriodKey,
      nextAttemptAt: now,
      observedQuantity: state.bindingQuantity,
      appliedSeatPeriodKey: state.bindingPeriodKey,
      updatedAt: now,
    });
    return;
  }
  const sameSubscription = current.subscriptionId === binding.subscriptionId;
  await executor
    .update(organizationBillingStripeSeats)
    .set({
      appliedPaidCapacity: state.appliedPaidCapacity,
      billingPeriodEndsAt: binding.billingPeriodEndsAt,
      billingPeriodStartsAt: binding.billingPeriodStartsAt,
      customerId: binding.customerId,
      desiredPaidCapacity: state.desiredPaidCapacity,
      desiredRenewalQuantity: state.desiredRenewalQuantity,
      desiredRevision: current.desiredRevision + 1,
      desiredSeatPeriodKey: state.bindingPeriodKey,
      inFlightOperationId: state.inFlightOperationId,
      inFlightTargetCapacity: state.inFlightTargetCapacity,
      lastInvoiceId: sameSubscription ? current.lastInvoiceId : null,
      leaseExpiresAt: state.leaseExpiresAt,
      leaseId: state.leaseId,
      nextAttemptAt: now,
      observedQuantity: state.bindingQuantity,
      priceId: binding.priceId,
      appliedSeatPeriodKey: state.bindingPeriodKey,
      subscriptionId: binding.subscriptionId,
      subscriptionItemId: binding.subscriptionItemId,
      updatedAt: now,
    })
    .where(eq(organizationBillingStripeSeats.id, current.id));
}

async function bindOrganizationStripeSeatsInTransaction(
  executor: DatabaseSession,
  binding: StripeSeatBindingInput,
  now: Date,
): Promise<StripeSeatBindingOutcome> {
  const billingQuery = executor
    .select({
      providerSubscriptionId: organizationBilling.providerSubscriptionId,
      seatCount: organizationBilling.seatCount,
      seatPeriodKey: organizationBilling.seatPeriodKey,
      status: organizationBilling.status,
    })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, binding.organizationId))
    .limit(1);
  const [billing] = await billingQuery.for("update", {
    of: organizationBilling,
  });
  if (!billing) {
    throw new Error("Organization billing not found for Stripe subscription");
  }
  if (
    billing.status === "deleting" ||
    billing.status === "purged" ||
    (await isOperatorOrganization(executor, binding.organizationId))
  ) {
    return { status: "stale" };
  }

  const [current] = await executor
    .select()
    .from(organizationBillingStripeSeats)
    .where(
      eq(organizationBillingStripeSeats.organizationId, binding.organizationId),
    )
    .limit(1);
  const bindingPeriodKey = paidSeatPeriodKey(binding);
  const currentExpired =
    current?.subscriptionId != null &&
    current.subscriptionId !== binding.subscriptionId
      ? await hasAppliedStripeExpiration({
          billingStatus: billing.status,
          binding: current,
          executor,
          organizationId: binding.organizationId,
        })
      : false;
  const bindingOrder = resolveStripeSeatBindingOrder({
    billingProviderSubscriptionId: billing.providerSubscriptionId,
    candidate: binding,
    current,
    currentExpired,
  });
  if (bindingOrder !== "accepted") {
    return { status: bindingOrder };
  }
  const state = resolveBindingState(
    billing,
    current,
    binding,
    bindingPeriodKey,
  );
  await persistStripeSeatBinding({ binding, current, executor, now, state });
  return { status: "accepted" };
}

/** Persists the exact Stripe subscription item before RevenueCat association. */
export async function runBindOrganizationStripeSeatsWorkflow(
  db: ApiDatabase,
  binding: StripeSeatBindingInput,
  now: Date = new Date(),
): Promise<StripeSeatBindingOutcome> {
  return db.transaction((tx) =>
    bindOrganizationStripeSeatsInTransaction(tx, binding, now),
  );
}

/** Records the invoice after the binding establishes its provider period. */
export async function runRecordStripeSeatRenewalWorkflow(
  db: ApiDatabase,
  input: StripeSeatBindingInput & { readonly invoiceId: string },
  now: Date = new Date(),
): Promise<StripeSeatBindingOutcome> {
  return db.transaction(async (tx) => {
    const outcome = await bindOrganizationStripeSeatsInTransaction(
      tx,
      input,
      now,
    );
    if (outcome.status !== "accepted") {
      return outcome;
    }
    await tx
      .update(organizationBillingStripeSeats)
      .set({ lastInvoiceId: input.invoiceId, updatedAt: now })
      .where(
        and(
          eq(
            organizationBillingStripeSeats.organizationId,
            input.organizationId,
          ),
          eq(
            organizationBillingStripeSeats.subscriptionId,
            input.subscriptionId,
          ),
          eq(
            organizationBillingStripeSeats.subscriptionItemId,
            input.subscriptionItemId,
          ),
        ),
      );
    return outcome;
  });
}
