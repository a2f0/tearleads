import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  organizations,
  type RootAuditAction,
  rootAuditEvents,
  users,
} from "@tearleads/api-shared/schema";
import type { RootAuditEventResponse } from "@tearleads/validators/response";
import { and, eq, or } from "drizzle-orm";
import { firstPage, listedAfter, newestFirst } from "../../utils/newestFirst";

export interface RootAuditEventInput {
  readonly action: RootAuditAction;
  readonly actorUserId: string;
  readonly filter: string | null;
  readonly sourceIpAddress: string | null;
  readonly targetOrganizationId?: string | undefined;
  readonly targetUserId?: string | undefined;
}

export async function insertRootAuditEvent(
  executor: DatabaseSession,
  input: RootAuditEventInput,
): Promise<void> {
  await executor.insert(rootAuditEvents).values({
    action: input.action,
    actorUserId: input.actorUserId,
    filter: input.filter,
    sourceIpAddress: input.sourceIpAddress,
    targetOrganizationId: input.targetOrganizationId ?? null,
    targetUserId: input.targetUserId ?? null,
  });
}

/**
 * The audit columns an audit-trail subject ID fills: an identity's, an
 * organization's, or neither when it names no one. Reads only IDs.
 */
export async function findRootAuditSubject(
  executor: DatabaseSession,
  subjectId: string,
): Promise<Pick<RootAuditEventInput, "targetOrganizationId" | "targetUserId">> {
  const [user] = await executor
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, subjectId))
    .limit(1);
  if (user) {
    return { targetUserId: user.id };
  }
  const [organization] = await executor
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, subjectId))
    .limit(1);
  return organization ? { targetOrganizationId: organization.id } : {};
}

interface ListRootAuditEventsInput {
  /** Return events recorded strictly before this one, newest first. */
  readonly afterEventId?: string | undefined;
  readonly limit: number;
  readonly subjectId?: string | undefined;
}

interface ListRootAuditEventsResult {
  readonly events: RootAuditEventResponse[];
  /** The last returned event id when more events remain, else null. */
  readonly nextAfterEventId: string | null;
}

const order = { at: rootAuditEvents.occurredAt, id: rootAuditEvents.id };

export async function listRootAuditEvents(
  executor: DatabaseSession,
  input: ListRootAuditEventsInput,
): Promise<ListRootAuditEventsResult> {
  const { subjectId } = input;
  const namesSubject =
    subjectId === undefined
      ? undefined
      : or(
          eq(rootAuditEvents.actorUserId, subjectId),
          eq(rootAuditEvents.targetUserId, subjectId),
          eq(rootAuditEvents.targetOrganizationId, subjectId),
        );
  const rows = await executor
    .select({
      action: rootAuditEvents.action,
      actorSigningKeyFingerprint: users.fingerprint,
      actorUserId: rootAuditEvents.actorUserId,
      filter: rootAuditEvents.filter,
      id: rootAuditEvents.id,
      occurredAt: rootAuditEvents.occurredAt,
      sourceIpAddress: rootAuditEvents.sourceIpAddress,
      targetOrganizationId: rootAuditEvents.targetOrganizationId,
      targetUserId: rootAuditEvents.targetUserId,
    })
    .from(rootAuditEvents)
    .leftJoin(users, eq(users.id, rootAuditEvents.actorUserId))
    .where(and(namesSubject, listedAfter(executor, order, input.afterEventId)))
    .orderBy(...newestFirst(order))
    .limit(input.limit + 1);

  const { page, nextAfterId } = firstPage(rows, input.limit);
  return {
    events: page.map((row) => ({
      ...row,
      occurredAt: row.occurredAt.toISOString(),
    })),
    nextAfterEventId: nextAfterId,
  };
}
