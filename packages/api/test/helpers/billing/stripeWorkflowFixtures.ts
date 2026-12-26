import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBilling,
  organizationBillingStripeSeats,
} from "@tearleads/api-shared/schema";
import type { SyncBillingTier } from "@tearleads/validators/billing";
import { eq } from "drizzle-orm";
import { runClaimNativeSubscriptionWorkflow } from "../../../src/workflows/billing/nativeSubscriptionClaim";
import { runAcquireStripeCheckoutAttemptWorkflow } from "../../../src/workflows/billing/stripeCheckout";
import type { StripeSeatBindingInput } from "../../../src/workflows/billing/stripeSeatState";

export function buildStripeSeatBinding(input: {
  readonly endsAt: Date;
  readonly organizationId: string;
  readonly quantity: number;
  readonly startsAt: Date;
  readonly subscriptionName?: string;
}): StripeSeatBindingInput {
  const subscriptionName = input.subscriptionName ?? input.organizationId;
  return {
    billingPeriodEndsAt: input.endsAt,
    billingPeriodStartsAt: input.startsAt,
    customerId: "cus_seats",
    organizationId: input.organizationId,
    priceId:
      input.quantity <= 1
        ? "price_solo"
        : input.quantity <= 5
          ? "price_team_5"
          : "price_team_10",
    seatQuantity: input.quantity,
    subscriptionId: `sub_${subscriptionName}`,
    subscriptionItemId: `si_${subscriptionName}`,
  };
}

export async function seedStripeSeatScenario(input: {
  readonly billing?: Omit<
    typeof organizationBilling.$inferInsert,
    "organizationId"
  >;
  readonly organizationId?: string;
  readonly seats?: Omit<
    typeof organizationBillingStripeSeats.$inferInsert,
    "organizationId"
  >;
}): Promise<string> {
  const organizationId = input.organizationId ?? crypto.randomUUID();
  if (input.billing) {
    await db.insert(organizationBilling).values({
      organizationId,
      ...input.billing,
    });
  }
  if (input.seats) {
    await db.insert(organizationBillingStripeSeats).values({
      organizationId,
      ...input.seats,
    });
  }
  return organizationId;
}

export function buildNativeClaimSubscription(subscriptionId: string) {
  return {
    currentPeriodEndsAt: new Date("2030-02-01T00:00:00Z"),
    currentPeriodStartsAt: new Date("2030-01-01T00:00:00Z"),
    productId: "sync_team_5_monthly:monthly",
    store: "play_store" as const,
    subscriptionId,
  };
}

type ClaimNativeSubscriptionInput = Parameters<
  typeof runClaimNativeSubscriptionWorkflow
>[0];

export function claimNativeSubscription(
  input: Omit<
    ClaimNativeSubscriptionInput,
    "db" | "requireSessionAccess" | "sourceId"
  > & {
    readonly requireSessionAccess?: boolean;
    readonly sourceId?: string;
  },
) {
  return runClaimNativeSubscriptionWorkflow({
    ...input,
    db,
    requireSessionAccess: input.requireSessionAccess ?? false,
    sourceId: input.sourceId ?? crypto.randomUUID(),
  });
}

export function acquireStripeCheckoutAttempt(input: {
  readonly mode: "hosted" | "inline";
  readonly now: Date;
  readonly organizationId: string;
  readonly plan: SyncBillingTier;
  readonly token: string;
  readonly userId: string;
}): ReturnType<typeof runAcquireStripeCheckoutAttemptWorkflow> {
  return runAcquireStripeCheckoutAttemptWorkflow(
    db,
    input.organizationId,
    input.userId,
    input.mode,
    {
      createAttemptId: () => input.token,
      now: input.now,
      plan: input.plan,
    },
  );
}

export async function readProvisionedTrialEndsAt(
  organizationId: string,
): Promise<Date> {
  const [trial] = await db
    .select({ trialEndsAt: organizationBilling.trialEndsAt })
    .from(organizationBilling)
    .where(eq(organizationBilling.organizationId, organizationId));
  if (!trial?.trialEndsAt) {
    throw new Error("expected provisioned trial");
  }
  return trial.trialEndsAt;
}
