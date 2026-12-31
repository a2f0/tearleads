import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { getSyncBillingTierForNativeProduct } from "@tearleads/validators/billing";
import type { RevenueCatWebhookEvent } from "@tearleads/validators/request";
import { isUuidV4String } from "@tearleads/validators/util";
import { normalizeRevenueCatOptionalString } from "../../../billing/revenuecatWebhook";
import { requireDirectOrganizationAccess } from "../../organizations/access";
import { OrganizationManagerError } from "../../organizations/errors";
import { hasAcceptedPlayReplacement } from "../nativeSubscriptionIdentity";
import {
  canInferNativeBindingWithoutReceiptId,
  resolveRetainedNativeSubscriptionOrganizationForUser,
} from "../nativeSubscriptionResolution";
import { isBuyerPersonalOrPurgedReplacementOrganization } from "../personalOrganizationTarget";
import type { VerifiedPlayReplacement } from "./revenuecatPlayReplacement";

const NON_NATIVE_REVENUECAT_STORES = new Set([
  "PROMOTIONAL",
  "RC_BILLING",
  "STRIPE",
]);
const RECOGNIZED_NATIVE_REVENUECAT_STORES = new Set([
  "APP_STORE",
  "PLAY_STORE",
  "TEST_STORE",
]);

/** Whether a provider value is safe to use as authority for native writes. */
export function isRecognizedNativeRevenueCatStore(
  store: string | null | undefined,
): boolean {
  return RECOGNIZED_NATIVE_REVENUECAT_STORES.has(store?.toUpperCase() ?? "");
}

/**
 * Whether a RevenueCat grant requires the restrictive personal-org policy.
 * Unknown and missing store values fail closed as native: only the explicitly
 * supported non-native lanes may bypass device-store restrictions.
 */
export function isNativeRevenueCatStore(
  store: string | null | undefined,
): boolean {
  return !NON_NATIVE_REVENUECAT_STORES.has(
    store?.toUpperCase() ?? "UNKNOWN_STORE",
  );
}

async function isOrganizationAdmin(
  executor: DatabaseSession,
  organizationId: string,
  userId: string,
): Promise<boolean> {
  try {
    await requireDirectOrganizationAccess({
      executor,
      organizationId,
      requireAdmin: true,
      userId,
    });
    return true;
  } catch (error) {
    if (error instanceof OrganizationManagerError) {
      return false;
    }
    throw error;
  }
}

async function hasPriorNativeProductChange(input: {
  readonly currentProviderSubscriptionId: string | null;
  readonly event: RevenueCatWebhookEvent;
  readonly executor: DatabaseSession;
  readonly organizationId: string;
  readonly verifiedReplacement?: VerifiedPlayReplacement | null | undefined;
}): Promise<boolean> {
  if (
    input.event.type !== "INITIAL_PURCHASE" &&
    input.event.type !== "RENEWAL"
  ) {
    return false;
  }
  return hasAcceptedPlayReplacement({
    appUserId: input.event.app_user_id,
    currentSubscriptionId: input.currentProviderSubscriptionId,
    executor: input.executor,
    organizationId: input.organizationId,
    productId: normalizeRevenueCatOptionalString(input.event.product_id),
    store: input.event.store ?? null,
    subscriptionId: normalizeRevenueCatOptionalString(
      input.event.original_transaction_id,
    ),
    verifiedReplacement: input.verifiedReplacement,
  });
}

/** Returns the buyer-policy reason a paid grant must be ignored, if any. */
export async function resolveRevenueCatBuyerIgnoredReason(input: {
  readonly currentProviderCustomerId: string | null;
  readonly currentProviderProductId: string | null;
  readonly currentProviderSubscriptionId: string | null;
  readonly event: RevenueCatWebhookEvent;
  readonly executor: DatabaseSession;
  readonly organizationId: string;
  readonly verifiedReplacement?: VerifiedPlayReplacement | null | undefined;
}): Promise<string | null> {
  const sameProviderCustomer =
    input.currentProviderCustomerId === input.event.app_user_id;
  const isNativeStore = isNativeRevenueCatStore(input.event.store);
  const originalTransactionId = normalizeRevenueCatOptionalString(
    input.event.original_transaction_id,
  );
  if (isNativeStore) {
    if (
      sameProviderCustomer &&
      getSyncBillingTierForNativeProduct(input.currentProviderProductId) &&
      input.currentProviderSubscriptionId &&
      (originalTransactionId === input.currentProviderSubscriptionId ||
        (await hasPriorNativeProductChange(input)) ||
        (!originalTransactionId &&
          canInferNativeBindingWithoutReceiptId(input.event.type) &&
          (await resolveRetainedNativeSubscriptionOrganizationForUser(
            input.executor,
            input.event.app_user_id,
          )) === input.organizationId))
    ) {
      return null;
    }
    if (!isUuidV4String(input.event.app_user_id)) {
      return "Native purchase buyer is not a Tearleads user";
    }
    if (
      !(await isBuyerPersonalOrPurgedReplacementOrganization(
        input.executor,
        input.event.app_user_id,
        input.organizationId,
      ))
    ) {
      return "Native purchases may only fund the buyer's personal organization";
    }
  }
  if (sameProviderCustomer) {
    return null;
  }
  if (
    !isUuidV4String(input.event.app_user_id) ||
    !(await isOrganizationAdmin(
      input.executor,
      input.organizationId,
      input.event.app_user_id,
    ))
  ) {
    return "Buyer is not an organization admin";
  }
  return null;
}
