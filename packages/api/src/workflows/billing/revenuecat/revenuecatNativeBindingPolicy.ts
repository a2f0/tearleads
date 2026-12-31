import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { organizationBilling } from "@tearleads/api-shared/schema";
import { getSyncBillingTierForNativeProduct } from "@tearleads/validators/billing";
import type { RevenueCatWebhookEvent } from "@tearleads/validators/request";
import { and, eq } from "drizzle-orm";
import {
  normalizeRevenueCatOptionalString,
  type RevenueCatBillingTransition,
} from "../../../billing/revenuecatWebhook";
import {
  matchesLockedNativeStore,
  matchesLockedNativeSubscription,
} from "../nativeSubscriptionIdentity";
import {
  isNativeRevenueCatStore,
  isRecognizedNativeRevenueCatStore,
} from "./revenuecatBuyerPolicy";
import type { VerifiedPlayReplacement } from "./revenuecatPlayReplacement";
import {
  isNativePurchaseEventType,
  resolveNativeStripeConflictReason,
} from "./revenuecatProviderConflict";
import type { LockedBillingIdentity } from "./revenuecatStripeResolution";

const NATIVE_EVENT_CONFLICTS_WITH_EXISTING_SUBSCRIPTION_REASON =
  "Native event conflicts with an existing native subscription";
const NATIVE_PURCHASE_MISSING_SUBSCRIPTION_REASON =
  "Native purchase is missing a subscription identifier";

type NativeGrantDisposition =
  | {
      kind: "continue";
      deleteStripeBinding: false;
      ignoredReason: null;
      preserveStripeBinding: boolean;
      skipStripeSeatSync: boolean;
      transition: RevenueCatBillingTransition;
      warning: string | null;
    }
  | { kind: "retry"; reason: string };

function hasLiveNativeBinding(
  billing: LockedBillingIdentity | undefined,
): boolean {
  const statusCanBill =
    billing?.status === "active" || billing?.status === "trialing";
  return Boolean(
    statusCanBill &&
      billing.provider === "revenuecat" &&
      billing.providerSubscriptionId &&
      getSyncBillingTierForNativeProduct(billing.providerProductId),
  );
}

function hasRetainedNativeBinding(
  billing: LockedBillingIdentity | undefined,
): boolean {
  return Boolean(
    billing?.provider === "revenuecat" &&
      billing.providerSubscriptionId &&
      getSyncBillingTierForNativeProduct(billing.providerProductId),
  );
}

export async function resolveNativeProductChangeConflict(input: {
  readonly billing: LockedBillingIdentity | undefined;
  readonly event: RevenueCatWebhookEvent;
  readonly executor: DatabaseSession;
  readonly organizationId: string | null;
  readonly transition: RevenueCatBillingTransition;
}): Promise<string | null> {
  if (input.transition.kind !== "schedule") return null;
  if (!input.billing || !input.organizationId) {
    return NATIVE_EVENT_CONFLICTS_WITH_EXISTING_SUBSCRIPTION_REASON;
  }
  const matchesStore = await matchesLockedNativeStore({
    billing: input.billing,
    event: input.event,
    executor: input.executor,
    organizationId: input.organizationId,
  });
  const matchesToken =
    input.billing.providerSubscriptionId ===
    normalizeRevenueCatOptionalString(input.event.original_transaction_id);
  return matchesStore && matchesToken
    ? null
    : NATIVE_EVENT_CONFLICTS_WITH_EXISTING_SUBSCRIPTION_REASON;
}

export async function resolveNativeGrantDisposition(input: {
  readonly billing: LockedBillingIdentity | undefined;
  readonly event: RevenueCatWebhookEvent;
  readonly executor: DatabaseSession;
  readonly now: Date;
  readonly organizationId: string | null;
  readonly skipStripeSeatSync: boolean;
  readonly transition: RevenueCatBillingTransition;
  readonly warning: string | null;
  readonly verifiedReplacement?: VerifiedPlayReplacement | null | undefined;
}): Promise<NativeGrantDisposition> {
  const nativeStripeConflict =
    input.transition.kind === "grant" && input.organizationId && input.billing
      ? await resolveNativeStripeConflictReason({
          billing: input.billing,
          executor: input.executor,
          now: input.now,
          organizationId: input.organizationId,
          store: input.event.store,
        })
      : null;
  const matchesNativeLifecycle =
    input.billing !== undefined &&
    input.organizationId !== null &&
    (await matchesLockedNativeSubscription({
      billing: input.billing,
      event: input.event,
      executor: input.executor,
      organizationId: input.organizationId,
      verifiedReplacement: input.verifiedReplacement,
    }));
  const nativeBindingConflict =
    input.transition.kind === "grant" &&
    hasRetainedNativeBinding(input.billing) &&
    !matchesNativeLifecycle &&
    (hasLiveNativeBinding(input.billing) ||
      !isNativePurchaseEventType(input.event.type));
  const originalTransactionId = normalizeRevenueCatOptionalString(
    input.event.original_transaction_id,
  );
  const tokenlessNativePurchase =
    input.transition.kind === "grant" &&
    isNativeRevenueCatStore(input.event.store) &&
    isNativePurchaseEventType(input.event.type) &&
    !originalTransactionId &&
    !matchesNativeLifecycle;
  const nativeRevokeConflict =
    input.transition.kind === "revoke" &&
    isNativeRevenueCatStore(input.event.store) &&
    (!originalTransactionId || !matchesNativeLifecycle);
  const conflictReason = nativeConflictReason({
    existingSubscriptionConflict: nativeBindingConflict || nativeRevokeConflict,
    nativeStripeConflict,
    tokenlessNativePurchase,
  });
  if (
    conflictReason !== null &&
    (nativeBindingConflict ||
      isNativePurchaseEventType(input.event.type) ||
      !matchesNativeLifecycle)
  ) {
    console.error(
      `RevenueCat paid grant ${input.event.id} was not applied: ${conflictReason}`,
    );
    return { kind: "retry", reason: conflictReason };
  }
  return {
    deleteStripeBinding: false,
    ignoredReason: null,
    kind: "continue",
    preserveStripeBinding: nativeStripeConflict !== null,
    skipStripeSeatSync:
      input.skipStripeSeatSync || nativeStripeConflict !== null,
    transition: input.transition,
    warning: joinedWarning(input.warning, nativeStripeConflict),
  };
}

function nativeConflictReason(input: {
  readonly existingSubscriptionConflict: boolean;
  readonly nativeStripeConflict: string | null;
  readonly tokenlessNativePurchase: boolean;
}): string | null {
  if (input.tokenlessNativePurchase) {
    return NATIVE_PURCHASE_MISSING_SUBSCRIPTION_REASON;
  }
  return input.existingSubscriptionConflict
    ? NATIVE_EVENT_CONFLICTS_WITH_EXISTING_SUBSCRIPTION_REASON
    : input.nativeStripeConflict;
}

function joinedWarning(...reasons: readonly (string | null)[]): string | null {
  return (
    reasons.filter((reason): reason is string => reason !== null).join("; ") ||
    null
  );
}

/** True when another org now owns this native subscription under the billing lock. */
export async function hasNativeBindingChanged(input: {
  readonly billing: LockedBillingIdentity | undefined;
  readonly event: RevenueCatWebhookEvent;
  readonly executor: DatabaseSession;
  readonly organizationId: string | null;
}): Promise<boolean> {
  const subscriptionId = normalizeRevenueCatOptionalString(
    input.event.original_transaction_id,
  );
  if (
    !input.billing ||
    input.organizationId === null ||
    !subscriptionId ||
    !isRecognizedNativeRevenueCatStore(input.event.store) ||
    (input.billing.provider === "revenuecat" &&
      input.billing.providerSubscriptionId === subscriptionId)
  ) {
    return false;
  }
  const [owner] = await input.executor
    .select({ organizationId: organizationBilling.organizationId })
    .from(organizationBilling)
    .where(
      and(
        eq(organizationBilling.provider, "revenuecat"),
        eq(organizationBilling.providerSubscriptionId, subscriptionId),
      ),
    )
    .limit(1);
  return owner !== undefined && owner.organizationId !== input.organizationId;
}
