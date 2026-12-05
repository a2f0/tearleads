import { isPlainObject } from "@tearleads/validators/isPlainObject";
import type { RootAuditEventsResponse } from "@tearleads/validators/response";
import { isUuidV4String } from "@tearleads/validators/util";
import { z } from "zod";
import { decodeCursor, encodeCursor } from "../../utils/cursor";
import {
  findRootAuditSubject,
  insertRootAuditEvent,
  listRootAuditEvents,
} from "../../workflows/root/auditEvents";
import { loadOperatorOrganizationId } from "../../workflows/root/operatorOrganization";
import { createDatabaseWorkflowService } from "../databaseWorkflowService";
import type { ApiServiceRuntime } from "../runtime";

const DEFAULT_ROOT_AUDIT_PAGE_SIZE = 50;
const MAX_ROOT_AUDIT_PAGE_SIZE = 200;

export class RootAuditError extends Error {
  constructor(
    message: string,
    readonly status: 400,
  ) {
    super(message);
  }
}

/**
 * Records one operator action. Callers await it before reading or changing
 * anything, so a failed write refuses the request instead of serving it
 * unrecorded.
 */
export const recordRootAuditEvent =
  createDatabaseWorkflowService(insertRootAuditEvent);

/**
 * Viewing a subject's audit trail is a lookup of that subject, so the event
 * names it as its target and it lands in the trail it viewed.
 */
export const resolveAuditSubject =
  createDatabaseWorkflowService(findRootAuditSubject);

/**
 * The listing filters an operator applied, as a query string with sorted keys.
 * Absent and empty values are dropped; null when nothing remains.
 */
export function formatRootAuditFilter(
  filters: Readonly<Record<string, string | undefined>>,
): string | null {
  const entries = Object.entries(filters)
    .filter((entry): entry is [string, string] => Boolean(entry[1]))
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return entries.length === 0 ? null : new URLSearchParams(entries).toString();
}

// Unknown keys never carried meaning; parsing drops them.
const rootAuditCursorSchema = z
  .custom<Record<string, unknown>>(isPlainObject)
  .pipe(z.object({ afterEventId: z.string().refine(isUuidV4String) }));

function parseRootAuditCursor(
  payload: unknown,
): { readonly afterEventId: string } | undefined {
  return rootAuditCursorSchema.safeParse(payload).data;
}

export async function listAuditEvents(
  runtime: ApiServiceRuntime,
  input: {
    readonly cursor?: string | undefined;
    readonly limit?: number | undefined;
    readonly subjectId?: string | undefined;
  },
): Promise<RootAuditEventsResponse> {
  const cursor =
    input.cursor === undefined
      ? undefined
      : decodeCursor(
          input.cursor,
          parseRootAuditCursor,
          () => new RootAuditError("Invalid cursor", 400),
        );
  const [result, operatorOrganizationId] = await Promise.all([
    listRootAuditEvents(runtime.db, {
      afterEventId: cursor?.afterEventId,
      limit: Math.min(
        input.limit ?? DEFAULT_ROOT_AUDIT_PAGE_SIZE,
        MAX_ROOT_AUDIT_PAGE_SIZE,
      ),
      subjectId: input.subjectId,
    }),
    loadOperatorOrganizationId(runtime.db),
  ]);
  return {
    events: result.events,
    nextCursor:
      result.nextAfterEventId === null
        ? null
        : encodeCursor({ afterEventId: result.nextAfterEventId }),
    operatorOrganizationId,
  };
}
