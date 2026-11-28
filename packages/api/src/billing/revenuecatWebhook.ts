import type {
  OrganizationBillingProvider,
  OrganizationBillingStatus,
} from "@tearleads/api-shared/schema";
import { getSyncBillingTierForNativeProduct } from "@tearleads/validators/billing";
import type { RevenueCatWebhookEvent } from "@tearleads/validators/request";
import { isUuidV4String } from "@tearleads/validators/util";
import { LAPSED_BILLING_PURGE_GRACE_MS } from "./organizationBilling";
import type { StripeApiDeps } from "./stripeApi";
import { getSubscriptionBinding } from "./stripeSubscriptionBinding";

/**
 * Environment variable holding the exact value RevenueCat must send in the
 * webhook `Authorization` header. Configured per tier in `.secrets/<tier>/*.env`
 * and mirrored in the RevenueCat dashboard. Absent → the webhook is disabled
 * (fails closed).
 */
const REVENUECAT_WEBHOOK_AUTH_ENV_KEY = "REVENUECAT_WEBHOOK_AUTH_HEADER";

const REVENUECAT_PROVIDER: OrganizationBillingProvider = "revenuecat";

/**
 * Subscriber attribute key whose value binds a RevenueCat purchase to the
 * organization being paid for. The client sets it when it starts a purchase on
 * behalf of an organization.
 */
const ORGANIZATION_SUBSCRIBER_ATTRIBUTE = "orgId";

/**
 * The `environment` value RevenueCat sends for a purchase made against a store
 * sandbox (StoreKit sandbox, TestFlight, Play internal testing).
 */
const SANDBOX_ENVIRONMENT = "SANDBOX";

/** RevenueCat's `store` value for a purchase processed by Stripe. */
const STRIPE_STORE = "STRIPE";
const PROMOTIONAL_STORE = "PROMOTIONAL";
const TEST_STORE = "TEST_STORE";
const RC_BILLING_STORE = "RC_BILLING";

/** Preserves non-blank provider identifiers while turning `""` into `null`. */
export function normalizeRevenueCatOptionalString(
  value: string | null | undefined,
): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

/**
 * Ignore reason for an event dropped by the sandbox gate. Exported so callers
 * can recognize *this* ignore among the many ordinary ones (an unhandled type,
 * a cancellation without lapse) rather than re-deriving it from the event.
 */
export const SANDBOX_IGNORED_REASON =
  "Sandbox environment event ignored on a production-only tier";

/** Paid product id that does not map to one of Tearleads' fixed tiers. */
export const UNCONFIGURED_SYNC_BILLING_TIER_REASON =
  "Event product is not a configured sync billing tier";

/**
 * Whether the event is a store-sandbox purchase this server must not apply.
 * Absent `environment` is treated as production (except `TEST_STORE`, which is
 * always sandbox-gated). `STRIPE`-store events are exempt because RevenueCat
 * marks Stripe test-mode transactions `SANDBOX`, and Stripe lookup already
 * binds events strictly to the tier's own Stripe key.
 */
function isGuardedSandboxEvent(event: RevenueCatWebhookEvent): boolean {
  const store = event.store?.toUpperCase();
  if (store === STRIPE_STORE) {
    return false;
  }
  if (store === TEST_STORE) {
    return true;
  }
  return event.environment?.toUpperCase() === SANDBOX_ENVIRONMENT;
}

/**
 * Event types that assert the entitlement is currently granted. RevenueCat
 * keeps the entitlement (and the `expiration_at_ms` it reports) valid through
 * billing-issue grace periods, so any of these transitions the org to `active`.
 */
const GRANT_EVENT_TYPES: ReadonlySet<string> = new Set([
  "INITIAL_PURCHASE",
  "RENEWAL",
  "UNCANCELLATION",
  "NON_RENEWING_PURCHASE",
  "SUBSCRIPTION_EXTENDED",
  "TEMPORARY_ENTITLEMENT_GRANT",
]);

export const BOUND_TIER_REUSE_EVENT_TYPES: ReadonlySet<string> = new Set([
  "RENEWAL",
  "UNCANCELLATION",
  "NON_RENEWING_PURCHASE",
  "SUBSCRIPTION_EXTENDED",
  "TEMPORARY_ENTITLEMENT_GRANT",
]);

export const BOUND_REVENUECAT_TIER_REQUIRED_REASON =
  "Lifecycle grant requires the organization's bound RevenueCat tier";

/** PRODUCT_CHANGE announces a requested change; a later store event makes it effective. */
export const BOUND_REVENUECAT_PRODUCT_CHANGE_REQUIRED_REASON =
  "Product change requires the organization's bound RevenueCat subscription";

/** Non-native plan changes are authoritative in their own billing provider. */
export const NON_NATIVE_REVENUECAT_PRODUCT_CHANGE_REASON =
  "Non-native product changes are managed by their billing provider";

/** Unknown store values cannot safely authorize native plan changes. */
export const UNKNOWN_REVENUECAT_PRODUCT_CHANGE_STORE_REASON =
  "Product change store is not a recognized native store";

/** Immediate Play changes omit a destination and are settled by INITIAL_PURCHASE. */
export const PLAY_PRODUCT_CHANGE_WITHOUT_DESTINATION_REASON =
  "Google Play product change has no deferred destination";

/** An App Store change without a destination cannot identify the new tier. */
export const APP_PRODUCT_CHANGE_WITHOUT_DESTINATION_REASON =
  "App Store product change has no destination";

/** Product id stored in the durable event row for pending-plan read models. */
export function resolveRevenueCatRecordedProductId(
  event: RevenueCatWebhookEvent,
): string | null {
  return event.type === "PRODUCT_CHANGE"
    ? normalizeRevenueCatOptionalString(event.new_product_id)
    : normalizeRevenueCatOptionalString(event.product_id);
}

export function isRevenueCatGrantEventType(type: string): boolean {
  return GRANT_EVENT_TYPES.has(type);
}

/**
 * Event types that assert the entitlement was lost. `CANCELLATION` is
 * intentionally NOT here: it only turns off auto-renew, and the entitlement
 * stays valid until `EXPIRATION`.
 */
const REVOKE_EVENT_TYPES: ReadonlySet<string> = new Set([
  "EXPIRATION",
  "SUBSCRIPTION_PAUSED",
]);

interface RevenueCatGrantFields {
  status: OrganizationBillingStatus;
  provider: OrganizationBillingProvider;
  providerCustomerId: string;
  providerSubscriptionId: string | null;
  providerProductId: string | null;
  providerTransactionId: string | null;
  entitlementId: string | null;
  currentPeriodStartsAt: Date | null;
  currentPeriodEndsAt: Date | null;
  trialEndsAt: null;
  trialExpiryAttemptCount: 0;
  trialExpiryLastError: null;
  trialExpiryNextAttemptAt: null;
  disabledAt: null;
  purgeAfter: null;
  seatCount: number;
}

interface RevenueCatRevokeFields {
  status: OrganizationBillingStatus;
  disabledAt: Date;
  purgeAfter: Date;
  seatCount: 0;
  seatPeriodKey: null;
  trialExpiryAttemptCount: 0;
  trialExpiryLastError: null;
  trialExpiryNextAttemptAt: null;
}

interface RevenueCatScheduleFields {
  status: OrganizationBillingStatus;
}

/**
 * The billing effect a RevenueCat event has on an organization, computed purely
 * from the event. `grant`/`revoke` carry the exact `organization_billing`
 * columns to write; `ignore` records why the event was a no-op (unknown type,
 * cancellation-without-lapse, …).
 */
export type RevenueCatBillingTransition =
  | { kind: "grant"; fields: RevenueCatGrantFields }
  | { kind: "schedule"; fields: RevenueCatScheduleFields }
  | { kind: "revoke"; fields: RevenueCatRevokeFields }
  | { kind: "ignore"; reason: string };

/**
 * Reads the configured webhook authorization header value. Returns null when
 * unset so the route can fail closed rather than accept unauthenticated posts.
 */
export function readRevenueCatWebhookAuthToken(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const token = env[REVENUECAT_WEBHOOK_AUTH_ENV_KEY]?.trim();
  return token ? token : null;
}

/**
 * Resolves the organization a RevenueCat event targets from immutable
 * transaction `metadata.orgId`, falling back to the mutable `orgId` subscriber
 * attribute for native store bootstrap events.
 */
export function resolveOrganizationIdFromEvent(
  event: RevenueCatWebhookEvent,
): string | null {
  const metadataOrganizationId =
    resolveOrganizationIdFromTransactionMetadata(event);
  if (metadataOrganizationId) {
    return metadataOrganizationId;
  }
  const attributeValue =
    event.subscriber_attributes?.[ORGANIZATION_SUBSCRIBER_ATTRIBUTE]?.value;
  return typeof attributeValue === "string" && isUuidV4String(attributeValue)
    ? attributeValue
    : null;
}

/** Reads only the immutable per-transaction organization metadata. */
export function resolveOrganizationIdFromTransactionMetadata(
  event: RevenueCatWebhookEvent,
): string | null {
  const metadataValue = event.metadata?.[ORGANIZATION_SUBSCRIBER_ATTRIBUTE];
  return typeof metadataValue === "string" && isUuidV4String(metadataValue)
    ? metadataValue
    : null;
}

/**
 * The outcome of the immutable org resolution for one event: `resolved`
 * carries the org bound to the Stripe subscription; `none` means the event is
 * not from Stripe and ordinary store resolution applies; `error` means a
 * Stripe-store event could not be attributed immutably. The caller must defer
 * an unresolved Stripe event rather than fall back to the mutable subscriber
 * attribute, which can point at the wrong organization for a multi-org buyer.
 */
type StripeStoreOrgResolution =
  | {
      kind: "resolved";
      organizationId: string;
      priceId: string | null;
      seatCount: number | null;
    }
  | { kind: "none" }
  | { kind: "error" };

/**
 * Immutable org resolution for STRIPE-store events (direct checkout, issue
 * #1654). Stripe-store events do not always carry transaction metadata, and
 * the `orgId` subscriber attribute is customer-level and mutable — a
 * buyer admining several orgs would have every Stripe event resolve to
 * whichever org they purchased for LAST. But these events carry the Stripe
 * subscription or subscription-item id. A `sub_…` id can be looked up exactly
 * and the subscription's own metadata (written by our checkout) binds the org
 * immutably. An `si_…` id cannot be passed to the subscription endpoint; the
 * workflow resolves it through the durable local item binding before calling
 * this fallback.
 */
export async function resolveStripeStoreOrganizationId(
  event: RevenueCatWebhookEvent,
  deps: StripeApiDeps = {},
): Promise<StripeStoreOrgResolution> {
  if (event.store?.toUpperCase() !== STRIPE_STORE) {
    return { kind: "none" };
  }
  const identifiers = [
    event.original_transaction_id,
    event.transaction_id,
  ].filter((value): value is string => typeof value === "string");
  const subscriptionIds = [
    ...new Set(identifiers.filter((value) => value.startsWith("sub_"))),
  ];
  const subscriptionId = subscriptionIds[0];
  if (subscriptionIds.length !== 1 || !subscriptionId) {
    return { kind: "error" };
  }
  try {
    const binding = await getSubscriptionBinding(subscriptionId, deps);
    if (binding === null) {
      return { kind: "error" };
    }
    const subscriptionItemIds = [
      ...new Set(identifiers.filter((value) => value.startsWith("si_"))),
    ];
    if (
      subscriptionItemIds.length > 1 ||
      (subscriptionItemIds.length === 1 &&
        binding.subscriptionItemId !== subscriptionItemIds[0])
    ) {
      return { kind: "error" };
    }
    return binding.organizationId && isUuidV4String(binding.organizationId)
      ? {
          kind: "resolved",
          organizationId: binding.organizationId,
          priceId: binding.priceId,
          seatCount: binding.seatQuantity,
        }
      : { kind: "error" };
  } catch (error) {
    console.error(
      "Stripe subscription lookup for RevenueCat event failed:",
      error,
    );
    return { kind: "error" };
  }
}

function resolveEntitlementId(event: RevenueCatWebhookEvent): string | null {
  return normalizeRevenueCatOptionalString(event.entitlement_ids?.[0]);
}

function timestampMsToDate(value: number | null | undefined): Date | null {
  return value != null ? new Date(value) : null;
}

/** Product whose capacity a grant asserts after this event is applied. */
function resolveGrantedProductId(
  event: RevenueCatWebhookEvent,
  boundNativeProductId?: string,
): string | null {
  return (
    normalizeRevenueCatOptionalString(event.product_id) ??
    normalizeRevenueCatOptionalString(boundNativeProductId)
  );
}

/** Stripe may carry the subscription id only in `transaction_id`. */
function resolveGrantSubscriptionId(
  event: RevenueCatWebhookEvent,
  isStripeStore: boolean,
  options: RevenueCatClassificationOptions,
): string | null {
  const originalTransactionId = normalizeRevenueCatOptionalString(
    event.original_transaction_id,
  );
  if (originalTransactionId !== null) return originalTransactionId;
  return isStripeStore
    ? normalizeRevenueCatOptionalString(event.transaction_id)
    : normalizeRevenueCatOptionalString(options.boundProviderSubscriptionId);
}

/** Stripe grants keep the bound subscription's exact Price, not its Product. */
function resolveGrantProviderProductId(
  event: RevenueCatWebhookEvent,
  grantedProductId: string | null,
  options: RevenueCatClassificationOptions,
): string | null {
  const store = event.store?.toUpperCase();
  if (store === STRIPE_STORE) {
    return (
      normalizeRevenueCatOptionalString(options.stripePriceId) ??
      normalizeRevenueCatOptionalString(event.product_id)
    );
  }
  return store === PROMOTIONAL_STORE && grantedProductId
    ? `promotional:${grantedProductId}`
    : grantedProductId;
}

interface RevenueCatClassificationOptions {
  allowSandboxEvents?: boolean;
  boundNativeProductId?: string;
  boundNativeSeatCount?: number;
  boundProviderSubscriptionId?: string;
  stripePriceId?: string;
  stripeSeatCount?: number;
}

function classifyRevenueCatGrant(
  event: RevenueCatWebhookEvent,
  now: Date,
  options: RevenueCatClassificationOptions,
): RevenueCatBillingTransition {
  const isStripeStore = event.store?.toUpperCase() === STRIPE_STORE;
  const grantedProductId = resolveGrantedProductId(
    event,
    options.boundNativeProductId,
  );
  const tier = isStripeStore
    ? null
    : getSyncBillingTierForNativeProduct(grantedProductId);
  const seatCount = isStripeStore
    ? options.stripeSeatCount
    : (options.boundNativeSeatCount ?? tier?.seatLimit);
  if (!seatCount) {
    if (
      !isStripeStore &&
      !grantedProductId &&
      BOUND_TIER_REUSE_EVENT_TYPES.has(event.type)
    ) {
      return { kind: "ignore", reason: BOUND_REVENUECAT_TIER_REQUIRED_REASON };
    }
    return {
      kind: "ignore",
      reason: UNCONFIGURED_SYNC_BILLING_TIER_REASON,
    };
  }
  if (
    event.expiration_at_ms != null &&
    event.expiration_at_ms <= now.getTime()
  ) {
    return {
      kind: "ignore",
      reason: "Grant event period has already expired",
    };
  }
  return {
    kind: "grant",
    fields: {
      status: "active",
      provider: REVENUECAT_PROVIDER,
      providerCustomerId: event.app_user_id,
      providerSubscriptionId: resolveGrantSubscriptionId(
        event,
        isStripeStore,
        options,
      ),
      providerProductId: resolveGrantProviderProductId(
        event,
        grantedProductId,
        options,
      ),
      providerTransactionId: normalizeRevenueCatOptionalString(
        event.transaction_id,
      ),
      entitlementId: resolveEntitlementId(event),
      currentPeriodStartsAt: timestampMsToDate(event.purchased_at_ms),
      currentPeriodEndsAt: timestampMsToDate(event.expiration_at_ms),
      trialEndsAt: null,
      trialExpiryAttemptCount: 0,
      trialExpiryLastError: null,
      trialExpiryNextAttemptAt: null,
      disabledAt: null,
      purgeAfter: null,
      seatCount,
    },
  };
}

/** Maps a RevenueCat event to its pure billing effect (grant, schedule, revoke, ignore). */
export function classifyRevenueCatEvent(
  event: RevenueCatWebhookEvent,
  now: Date = new Date(),
  options: RevenueCatClassificationOptions = {},
): RevenueCatBillingTransition {
  if (isGuardedSandboxEvent(event) && options.allowSandboxEvents !== true) {
    return { kind: "ignore", reason: SANDBOX_IGNORED_REASON };
  }
  if (event.store?.toUpperCase() === RC_BILLING_STORE) {
    return {
      kind: "ignore",
      reason: "RevenueCat Web Billing grants are not supported",
    };
  }
  if (!event.app_user_id.trim()) {
    return { kind: "ignore", reason: "Event carried no app user id" };
  }

  // PRODUCT_CHANGE is informational; the workflow validates it against the
  // bound native subscription and records a pending change until settled.
  if (event.type === "PRODUCT_CHANGE") {
    return {
      kind: "ignore",
      reason: BOUND_REVENUECAT_PRODUCT_CHANGE_REQUIRED_REASON,
    };
  }

  if (isRevenueCatGrantEventType(event.type)) {
    return classifyRevenueCatGrant(event, now, options);
  }

  if (REVOKE_EVENT_TYPES.has(event.type)) {
    return {
      kind: "revoke",
      fields: {
        status: "disabled",
        disabledAt: now,
        purgeAfter: new Date(now.getTime() + LAPSED_BILLING_PURGE_GRACE_MS),
        seatCount: 0,
        seatPeriodKey: null,
        trialExpiryAttemptCount: 0,
        trialExpiryLastError: null,
        trialExpiryNextAttemptAt: null,
      },
    };
  }

  return { kind: "ignore", reason: `Unhandled event type: ${event.type}` };
}
