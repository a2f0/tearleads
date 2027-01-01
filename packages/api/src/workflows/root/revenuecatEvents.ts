import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { revenuecatWebhookEvents as events } from "@tearleads/api-shared/schema";
import type {
  RootOrganizationRevenuecatEventResponse,
  RootRevenuecatDisposition,
  RootRevenuecatEventResponse,
} from "@tearleads/validators/response";
import { and, eq, isNull, or, type SQL } from "drizzle-orm";
import { firstPage, listedAfter, newestFirst } from "../../utils/newestFirst";

const selection = {
  id: events.id,
  eventId: events.eventId,
  eventType: events.eventType,
  outcome: events.outcome,
  appUserId: events.appUserId,
  organizationId: events.organizationId,
  sourceOrganizationId: events.sourceOrganizationId,
  store: events.store,
  environment: events.environment,
  productId: events.productId,
  periodType: events.periodType,
  transactionId: events.transactionId,
  originalTransactionId: events.originalTransactionId,
  currency: events.currency,
  priceInPurchasedCurrencyMinor: events.priceInPurchasedCurrencyMinor,
  purchasedAt: events.purchasedAt,
  expirationAt: events.expirationAt,
  eventTimestamp: events.eventTimestamp,
  createdAt: events.createdAt,
};

type EventRow = Omit<
  RootRevenuecatEventResponse,
  "createdAt" | "eventTimestamp" | "expirationAt" | "purchasedAt"
> & {
  readonly createdAt: Date;
  readonly eventTimestamp: Date;
  readonly expirationAt: Date | null;
  readonly purchasedAt: Date | null;
};

function toResponse(row: EventRow): RootRevenuecatEventResponse {
  return {
    ...row,
    createdAt: row.createdAt.toISOString(),
    eventTimestamp: row.eventTimestamp.toISOString(),
    expirationAt: row.expirationAt?.toISOString() ?? null,
    purchasedAt: row.purchasedAt?.toISOString() ?? null,
  };
}

interface PageInput {
  /** Return deliveries strictly older than this one, newest first. */
  readonly afterId?: string | undefined;
  readonly limit: number;
}

const order = { at: events.eventTimestamp, id: events.id };

async function listPage(
  executor: DatabaseSession,
  where: SQL | undefined,
  input: PageInput,
) {
  const rows = await executor
    .select(selection)
    .from(events)
    .where(and(where, listedAfter(executor, order, input.afterId)))
    .orderBy(...newestFirst(order))
    .limit(input.limit + 1);
  return firstPage(rows, input.limit);
}

/**
 * An organization's deliveries, whatever their outcome: those resolved to it,
 * and the `TRANSFER`s that
 * moved a purchase away from it, which name it only as their source.
 */
export async function listRootOrganizationRevenuecatEvents(
  executor: DatabaseSession,
  input: PageInput & { readonly organizationId: string },
): Promise<{
  events: RootOrganizationRevenuecatEventResponse[];
  nextAfterId: string | null;
}> {
  const { page, nextAfterId } = await listPage(
    executor,
    or(
      eq(events.organizationId, input.organizationId),
      eq(events.sourceOrganizationId, input.organizationId),
    ),
    input,
  );
  return {
    events: page.map((row) => ({
      ...toResponse(row),
      role: row.organizationId === input.organizationId ? "target" : "source",
    })),
    nextAfterId,
  };
}

/** The webhook handler's disposition for a delivery it chose not to apply. */
const IGNORED_OUTCOME = "ignored";

function dispositionCondition(
  disposition: RootRevenuecatDisposition,
): SQL | undefined {
  const unmatched = isNull(events.organizationId);
  const ignored = eq(events.outcome, IGNORED_OUTCOME);
  if (disposition === "unmatched") return unmatched;
  if (disposition === "ignored") return ignored;
  return or(unmatched, ignored);
}

/**
 * Deliveries across every organization that resolved to none, or that the
 * handler ignored: where "I paid but sync didn't turn on" usually ends up.
 */
export async function listRootRevenuecatEventsReport(
  executor: DatabaseSession,
  input: PageInput & { readonly disposition: RootRevenuecatDisposition },
): Promise<{
  events: RootRevenuecatEventResponse[];
  nextAfterId: string | null;
}> {
  const { page, nextAfterId } = await listPage(
    executor,
    dispositionCondition(input.disposition),
    input,
  );
  return { events: page.map(toResponse), nextAfterId };
}
