import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  revenuecatWebhookEvents,
} from "@tearleads/api-shared/schema";
import type { RevenueCatWebhookEvent } from "@tearleads/validators/request";
import { and, eq, isNull, notInArray, or } from "drizzle-orm";
import {
  type RevenueCatApiDeps,
  verifyRevenueCatPlaySubscriptionReplacement,
} from "../../../billing/revenueCatApi";
import { normalizeRevenueCatOptionalString } from "../../../billing/revenuecatWebhook";

export interface VerifiedPlayReplacement {
  readonly appUserId: string;
  readonly organizationId: string;
  readonly predecessorSubscriptionId: string;
  readonly productId: string;
  readonly replacementSubscriptionId: string;
}

type PlayReplacementResolution =
  | { readonly kind: "none" }
  | { readonly kind: "distinct" }
  | { readonly kind: "unverified" }
  | { readonly kind: "unavailable" }
  | {
      readonly kind: "verified";
      readonly replacement: VerifiedPlayReplacement;
    };

export function matchesVerifiedPlayReplacement(
  replacement: VerifiedPlayReplacement | null | undefined,
  input: VerifiedPlayReplacement,
): boolean {
  return Boolean(
    replacement &&
      replacement.appUserId === input.appUserId &&
      replacement.organizationId === input.organizationId &&
      replacement.predecessorSubscriptionId ===
        input.predecessorSubscriptionId &&
      replacement.productId === input.productId &&
      replacement.replacementSubscriptionId === input.replacementSubscriptionId,
  );
}

/** Joins a product change to the live billing row of the subscription it names. */
export function boundPlaySubscription(appUserId: string) {
  return and(
    eq(
      organizationBilling.organizationId,
      revenuecatWebhookEvents.organizationId,
    ),
    eq(organizationBilling.provider, "revenuecat"),
    notInArray(organizationBilling.status, ["deleting", "purged"]),
    eq(organizationBilling.providerCustomerId, appUserId),
    eq(
      organizationBilling.providerSubscriptionId,
      revenuecatWebhookEvents.sourceOriginalTransactionId,
    ),
  );
}

/**
 * A Play product change of this user to this product: applied with it, or
 * recorded before its destination was known.
 */
export function acceptedPlayProductChange(input: {
  readonly appUserId: string;
  readonly productId: string;
}) {
  return and(
    eq(revenuecatWebhookEvents.appUserId, input.appUserId),
    eq(revenuecatWebhookEvents.eventType, "PRODUCT_CHANGE"),
    eq(
      revenuecatWebhookEvents.originalTransactionId,
      revenuecatWebhookEvents.sourceOriginalTransactionId,
    ),
    eq(revenuecatWebhookEvents.store, "PLAY_STORE"),
    or(
      and(
        eq(revenuecatWebhookEvents.outcome, "applied"),
        eq(revenuecatWebhookEvents.productId, input.productId),
      ),
      and(
        eq(revenuecatWebhookEvents.outcome, "ignored"),
        isNull(revenuecatWebhookEvents.productId),
      ),
    ),
  );
}

async function findPlayReplacementCandidates(input: {
  readonly appUserId: string;
  readonly db: ApiDatabase;
  readonly organizationId?: string;
  readonly productId: string;
}) {
  return input.db
    .select({
      organizationId: revenuecatWebhookEvents.organizationId,
      predecessorSubscriptionId:
        revenuecatWebhookEvents.sourceOriginalTransactionId,
    })
    .from(revenuecatWebhookEvents)
    .innerJoin(organizationBilling, boundPlaySubscription(input.appUserId))
    .where(
      and(
        acceptedPlayProductChange(input),
        input.organizationId
          ? eq(revenuecatWebhookEvents.organizationId, input.organizationId)
          : undefined,
      ),
    )
    .groupBy(
      revenuecatWebhookEvents.organizationId,
      revenuecatWebhookEvents.sourceOriginalTransactionId,
    )
    .limit(2);
}

/** Resolves local intent, then asks RevenueCat to attest the Play lineage. */
export async function resolveVerifiedPlayReplacement(input: {
  readonly appUserId: string;
  readonly db: ApiDatabase;
  readonly deps?: RevenueCatApiDeps;
  readonly organizationId?: string;
  readonly productId: string;
  readonly replacementSubscriptionId: string;
}): Promise<PlayReplacementResolution> {
  const candidates = await findPlayReplacementCandidates(input);
  const candidate = candidates[0];
  if (
    candidates.length !== 1 ||
    !candidate?.organizationId ||
    !candidate.predecessorSubscriptionId ||
    candidate.predecessorSubscriptionId === input.replacementSubscriptionId
  ) {
    return { kind: "none" };
  }
  const verification = await verifyRevenueCatPlaySubscriptionReplacement(
    {
      appUserId: input.appUserId,
      predecessorSubscriptionId: candidate.predecessorSubscriptionId,
      productId: input.productId,
      replacementSubscriptionId: input.replacementSubscriptionId,
    },
    input.deps,
  );
  if (verification.kind === "unavailable") return verification;
  if (verification.kind === "distinct") return verification;
  if (verification.kind === "not_found") return { kind: "unverified" };
  return {
    kind: "verified",
    replacement: {
      appUserId: input.appUserId,
      organizationId: candidate.organizationId,
      predecessorSubscriptionId: candidate.predecessorSubscriptionId,
      productId: input.productId,
      replacementSubscriptionId: input.replacementSubscriptionId,
    },
  };
}

export async function resolveVerifiedWebhookPlayReplacement(input: {
  readonly db: ApiDatabase;
  readonly deps?: RevenueCatApiDeps;
  readonly event: RevenueCatWebhookEvent;
}): Promise<VerifiedPlayReplacement | null | "unavailable"> {
  const { event } = input;
  const replacementSubscriptionId = normalizeRevenueCatOptionalString(
    event.original_transaction_id,
  );
  const productId = normalizeRevenueCatOptionalString(event.product_id);
  if (
    (event.type !== "INITIAL_PURCHASE" && event.type !== "RENEWAL") ||
    event.store?.toUpperCase() !== "PLAY_STORE" ||
    !replacementSubscriptionId ||
    !productId
  ) {
    return null;
  }
  const resolution = await resolveVerifiedPlayReplacement({
    appUserId: event.app_user_id,
    db: input.db,
    ...(input.deps ? { deps: input.deps } : {}),
    productId,
    replacementSubscriptionId,
  });
  if (resolution.kind === "unavailable" || resolution.kind === "unverified") {
    return "unavailable";
  }
  return resolution.kind === "verified" ? resolution.replacement : null;
}
