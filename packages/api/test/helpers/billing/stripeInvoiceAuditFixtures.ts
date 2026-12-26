import { spyOn } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationBillingInvoiceEvents,
  organizationBillingStripeSeats,
} from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import { processAuthenticatedStripeWebhook } from "../../../src/services/billing/stripeCheckout";
import { getDefaultApiServiceRuntime } from "../../../src/services/runtime";
import {
  createRespondingFetch,
  createWebhookBillingOrganization,
  REVENUECAT_WEBHOOK_ENV,
  STRIPE_WEBHOOK_ENV,
  stripeSubscriptionBody,
} from "../stripeWebhook";

export const DEFAULT_INVOICE_PERIOD_START = 1_783_036_800;
export const DEFAULT_INVOICE_PERIOD_END = 1_785_715_200;

export async function seedStripeInvoiceAuditOrg(
  options: {
    readonly organizationId?: string;
    readonly periodEnd?: number;
    readonly periodStart?: number;
    readonly price?: Parameters<typeof stripeSubscriptionBody>[6];
    readonly quantity?: number;
    readonly subscriptionItemId?: string;
  } = {},
) {
  const organizationId = options.organizationId ?? crypto.randomUUID();
  const subscriptionId = `sub_${organizationId}`;
  const subscriptionItemId =
    options.subscriptionItemId ?? `si_${organizationId}`;
  const invoiceId = `in_${organizationId}`;
  const subscription = stripeSubscriptionBody(
    options.quantity ?? 2,
    options.periodStart ?? DEFAULT_INVOICE_PERIOD_START,
    options.periodEnd ?? DEFAULT_INVOICE_PERIOD_END,
    subscriptionId,
    subscriptionItemId,
    organizationId,
    options.price,
  );
  await createWebhookBillingOrganization(organizationId);
  return {
    invoiceId,
    organizationId,
    subscription,
    subscriptionId,
    subscriptionItemId,
  };
}

export function partialPaidInvoiceEvent(input: {
  readonly billingReason: string;
  readonly created?: number;
  readonly id?: string;
  readonly invoiceId?: string;
  readonly subscriptionId: string;
}) {
  return {
    ...(input.created !== undefined ? { created: input.created } : {}),
    data: {
      object: {
        billing_reason: input.billingReason,
        ...(input.invoiceId !== undefined ? { id: input.invoiceId } : {}),
        subscription: input.subscriptionId,
      },
    },
    id: input.id ?? `evt_${input.invoiceId ?? input.subscriptionId}_partial`,
    type: "invoice.paid",
  };
}

export function deliverStripeInvoiceWebhook(
  event: Record<string, unknown>,
  options: {
    readonly revenueCatResponses?: Parameters<typeof createRespondingFetch>[0];
    readonly revenueCatUrls?: string[];
    readonly stripeResponses: Parameters<typeof createRespondingFetch>[0];
    readonly stripeUrls?: string[];
  },
) {
  return processAuthenticatedStripeWebhook(
    getDefaultApiServiceRuntime(),
    event,
    {
      ...(options.revenueCatResponses
        ? {
            revenueCat: {
              env: REVENUECAT_WEBHOOK_ENV,
              fetchImpl: createRespondingFetch(
                options.revenueCatResponses,
                options.revenueCatUrls ?? [],
              ),
            },
          }
        : {}),
      stripe: {
        env: STRIPE_WEBHOOK_ENV,
        fetchImpl: createRespondingFetch(
          options.stripeResponses,
          options.stripeUrls ?? [],
        ),
      },
    },
  );
}

export function readInvoiceEventsByInvoice(invoiceId: string) {
  return db
    .select()
    .from(organizationBillingInvoiceEvents)
    .where(eq(organizationBillingInvoiceEvents.invoiceId, invoiceId));
}

export function readInvoiceEventsByOrg(organizationId: string) {
  return db
    .select()
    .from(organizationBillingInvoiceEvents)
    .where(eq(organizationBillingInvoiceEvents.organizationId, organizationId));
}

export async function readStripeSeatRow(organizationId: string) {
  const [row] = await db
    .select()
    .from(organizationBillingStripeSeats)
    .where(eq(organizationBillingStripeSeats.organizationId, organizationId));
  return row;
}

export async function withMutedConsoleWarn<T>(
  body: (warnSpy: ReturnType<typeof spyOn>) => Promise<T> | T,
): Promise<T> {
  const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    return await body(warnSpy);
  } finally {
    warnSpy.mockRestore();
  }
}
