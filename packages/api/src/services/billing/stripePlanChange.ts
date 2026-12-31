import {
  BILLING_ERROR_CODES,
  type SyncBillingTier,
} from "@tearleads/validators/billing";
import type { StripePlanChange } from "@tearleads/validators/response";
import {
  getStripeSyncOption,
  isStripeCheckoutConfigured,
  type StripeApiDeps,
  StripeApiError,
} from "../../billing/stripeApi";
import { getSyncBillingTierForStripePrice } from "../../billing/stripeHttp";
import { upgradeSubscriptionPlan } from "../../billing/stripePlanUpgrade";
import { updateSubscriptionItemQuantity } from "../../billing/stripeSeatQuantity";
import {
  getSubscriptionBinding,
  type StripeSubscriptionBinding,
} from "../../billing/stripeSubscriptionBinding";
import { runResolveOrgSubscriptionForAdminWorkflow } from "../../workflows/billing/stripe/stripeCheckout";
import {
  type BegunStripePlanChange,
  runBeginStripePlanChangeWorkflow,
  runReadStripePlanSubscriptionWorkflow,
  stripePlanChangeUnavailable,
} from "../../workflows/billing/stripe/stripePlanChange";
import {
  runAbandonStripePlanChangeWorkflow,
  runFinishStripePlanUpgradeWorkflow,
  runFinishStripeRenewalChangeWorkflow,
} from "../../workflows/billing/stripe/stripePlanUpgradeSettlement";
import { OrganizationManagerError } from "../../workflows/organizations/errors";
import type { ApiServiceRuntime } from "../runtime";
import type { StripeCheckoutServiceDeps } from "./stripeCheckoutConfiguration";

type BegunUpgrade = Extract<BegunStripePlanChange, { kind: "upgrade" }>;
type BegunRenewal = Extract<BegunStripePlanChange, { kind: "renewal" }>;

interface UpgradeInput {
  readonly begun: BegunUpgrade;
  readonly organizationId: string;
  readonly plan: SyncBillingTier;
  readonly priceId: string;
  readonly runtime: ApiServiceRuntime;
  readonly stripe: StripeApiDeps;
}

/**
 * Changes an organization's active Stripe subscription from the plan at
 * `currentSeatCount` (the one the admin saw) to the plan with `priceId`
 * (workflows/billing/stripe/stripePlanChange.ts has the rules). A larger plan is
 * charged its prorated difference now and granted only once paid; a smaller
 * one is scheduled for renewal; the current plan cancels a scheduled change.
 * Null when Stripe is unconfigured.
 */
export async function changeStripePlan(
  runtime: ApiServiceRuntime,
  organizationId: string,
  sessionUserId: string,
  request: { readonly currentSeatCount: number; readonly priceId: string },
  deps: StripeCheckoutServiceDeps = {},
): Promise<StripePlanChange | null> {
  const { priceId } = request;
  // Authorize before Stripe is contacted for the plan's Price.
  await runResolveOrgSubscriptionForAdminWorkflow(
    runtime.db,
    organizationId,
    sessionUserId,
  );
  const stripe = deps.stripe ?? {};
  if (!isStripeCheckoutConfigured(stripe)) {
    return null;
  }
  const plan = getSyncBillingTierForStripePrice(priceId, stripe);
  if (!plan || !(await getStripeSyncOption(plan.id, stripe))) {
    throw stripePlanChangeUnavailable("The plan is not offered");
  }
  const begun = await runBeginStripePlanChangeWorkflow(
    runtime.db,
    organizationId,
    sessionUserId,
    {
      currentSeatCount: request.currentSeatCount,
      observed: await observeStripePlan(runtime, organizationId, stripe),
      plan,
    },
  );
  const change = { organizationId, plan, priceId, runtime, stripe };
  if (begun.kind === "renewal") {
    await changeRenewal({ ...change, begun });
    return begun.direction;
  }
  await upgrade({ ...change, begun });
  return "upgraded";
}

/**
 * Writes the renewal plan's Price to Stripe without proration, then records
 * it, so `scheduled` or `kept` is answered only once Stripe will renew at
 * it. A change that came too late is released unwritten. A write that failed
 * may still apply in Stripe, so it keeps the lease until it lapses: no newer
 * change can race it, and the worker then writes back the recorded renewal
 * plan's Price.
 */
async function changeRenewal(
  input: Omit<UpgradeInput, "begun"> & { readonly begun: BegunRenewal },
): Promise<void> {
  const { begun } = input;
  if (new Date() > begun.chargeBy) {
    await abandon(input);
    throw stripePlanChangeUnavailable(
      "The plan change took too long to start; try again",
    );
  }
  await updateSubscriptionItemQuantity(
    {
      idempotencyKey: `plan-renewal:${input.organizationId}:${begun.leaseId}`,
      prorationBehavior: "none",
      seatQuantity: begun.renewalSeatCount,
      subscriptionItemId: begun.subscriptionItemId,
    },
    input.stripe,
  );
  const recorded = await runFinishStripeRenewalChangeWorkflow(
    input.runtime.db,
    {
      leaseId: begun.leaseId,
      organizationId: input.organizationId,
      priceId: input.priceId,
      renewalSeatCount: begun.renewalSeatCount,
    },
  );
  if (!recorded) {
    throw stripePlanChangeUnavailable(
      "The subscription changed meanwhile; review the plans and choose again",
    );
  }
}

/**
 * The bound subscription's plan in Stripe, read before the change so a paid
 * upgrade not yet recorded is seen (the workflow's rules say why).
 */
async function observeStripePlan(
  runtime: ApiServiceRuntime,
  organizationId: string,
  stripe: StripeApiDeps,
) {
  const subscriptionId = await runReadStripePlanSubscriptionWorkflow(
    runtime.db,
    organizationId,
  );
  const binding = subscriptionId
    ? await getSubscriptionBinding(subscriptionId, stripe)
    : null;
  return subscriptionId && binding
    ? {
        billingPeriodStartsAt: binding.billingPeriodStartsAt,
        cancelAtPeriodEnd: binding.cancelAtPeriodEnd,
        organizationId: binding.organizationId,
        seatCount: binding.seatQuantity,
        status: binding.status,
        subscriptionId,
        subscriptionItemId: binding.subscriptionItemId,
      }
    : null;
}

/**
 * Pays for the upgrade, then grants it. A payment that did not go through
 * releases the change. A provider failure whose outcome is unknown keeps the
 * lease until it lapses rather than releasing it: Stripe may have applied the
 * upgrade, and a retry once the lease lapses finds it applied and grants it.
 */
async function upgrade(input: UpgradeInput): Promise<void> {
  // Nothing was written to Stripe before this read, so a failed read
  // releases the change.
  const binding = await getSubscriptionBinding(
    input.begun.subscriptionId,
    input.stripe,
  ).catch(async (error: unknown) => {
    await abandon(input);
    throw error;
  });
  if (!binding || !bindingMatchesBegun(input, binding)) {
    await abandon(input);
    throw stripePlanChangeUnavailable(
      "The Stripe subscription cannot be changed now; it may be renewing, so try again in a moment",
    );
  }
  // A retried upgrade whose payment settled after its first answer.
  const applied = binding.seatQuantity === input.plan.seatLimit;
  if (!applied && new Date() > input.begun.chargeBy) {
    await abandon(input);
    throw stripePlanChangeUnavailable(
      "The plan change took too long to start; try again",
    );
  }
  const itemSeatCount = binding.seatQuantity ?? 0;
  if (!applied && !(await charge(input, itemSeatCount))) {
    throw await declined(input, itemSeatCount);
  }
  await runFinishStripePlanUpgradeWorkflow(input.runtime.db, {
    leaseId: input.begun.leaseId,
    organizationId: input.organizationId,
    paidPeriodEndsAt: input.begun.paidPeriodEndsAt,
    paidPeriodStartsAt: input.begun.paidPeriodStartsAt,
    plan: input.plan,
    priceId: input.priceId,
    subscriptionId: input.begun.subscriptionId,
  });
}

/**
 * Releases an upgrade whose payment did not go through. If the charge first
 * restored the paid Price over a scheduled smaller plan's, the smaller Price
 * is written back before answering, so nothing changed in Stripe either.
 */
async function declined(
  input: UpgradeInput,
  itemSeatCount: number,
): Promise<OrganizationManagerError> {
  const { begun, organizationId } = input;
  if (itemSeatCount < begun.paidCapacity) {
    await updateSubscriptionItemQuantity(
      {
        idempotencyKey: `plan-baseline-undo:${organizationId}:${begun.leaseId}`,
        prorationBehavior: "none",
        seatQuantity: itemSeatCount,
        subscriptionItemId: begun.subscriptionItemId,
      },
      input.stripe,
    );
  }
  await abandon(input);
  return new OrganizationManagerError(
    "The payment for the larger plan did not go through; nothing changed",
    409,
    BILLING_ERROR_CODES.planChangePaymentFailed,
  );
}
/**
 * Whether Stripe's subscription is still the one the upgrade began for, in
 * the period its capacity was paid for (an extension moves only the end).
 * After a renewal Stripe has already charged a new period whose webhooks may
 * not have arrived; charging from the old period's capacity would then
 * misprice the upgrade.
 */
function bindingMatchesBegun(
  input: UpgradeInput,
  binding: StripeSubscriptionBinding,
): boolean {
  const { begun } = input;
  return (
    binding.seatQuantity !== null &&
    !binding.cancelAtPeriodEnd &&
    binding.organizationId === input.organizationId &&
    binding.subscriptionItemId === begun.subscriptionItemId &&
    binding.status === "active" &&
    begun.paidPeriodStartsAt !== null &&
    binding.billingPeriodStartsAt?.getTime() ===
      begun.paidPeriodStartsAt.getTime()
  );
}

/**
 * Charges the prorated difference from the capacity paid this period. A
 * scheduled smaller plan already lowered the item's Price, which Stripe would
 * prorate from, so the paid Price is restored first, without proration.
 */
async function charge(
  input: UpgradeInput,
  itemSeatQuantity: number,
): Promise<boolean> {
  const { begun, organizationId, stripe } = input;
  if (itemSeatQuantity < begun.paidCapacity) {
    await updateSubscriptionItemQuantity(
      {
        idempotencyKey: `plan-baseline:${organizationId}:${begun.leaseId}`,
        prorationBehavior: "none",
        seatQuantity: begun.paidCapacity,
        subscriptionItemId: begun.subscriptionItemId,
      },
      stripe,
    );
  }
  const outcome = await upgradeSubscriptionPlan(
    {
      idempotencyKey: `plan-upgrade:${organizationId}:${begun.leaseId}`,
      priceId: input.priceId,
      subscriptionId: begun.subscriptionId,
      subscriptionItemId: begun.subscriptionItemId,
    },
    stripe,
  );
  if (outcome === null) {
    throw new StripeApiError("subscription plan upgrade (unconfigured)", 502);
  }
  return outcome === "paid";
}

function abandon(input: {
  readonly begun: { readonly leaseId: string };
  readonly organizationId: string;
  readonly runtime: ApiServiceRuntime;
}): Promise<void> {
  return runAbandonStripePlanChangeWorkflow(input.runtime.db, {
    leaseId: input.begun.leaseId,
    organizationId: input.organizationId,
  });
}
