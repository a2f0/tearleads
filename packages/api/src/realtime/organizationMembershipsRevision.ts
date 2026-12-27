import { reportBackgroundFailure } from "../diagnostics/reportBackgroundFailure";
import type { WsConnection } from "./wsConnection";
import type { AppliedInterest } from "./wsRouting";

/** The revision of one user's membership list, as `GET /organization-memberships` returns it. */
export type ReadOrganizationMembershipsRevision = (
  userId: string,
) => Promise<string>;

/**
 * The revision a declaration's acknowledgement carries. Undefined, at once or
 * once the read settles, when it carries none and the client reads the list
 * as before.
 */
export type ReadDeclaredMembershipsRevision = (
  ws: WsConnection,
  declaration: Exclude<AppliedInterest, null>,
) => Promise<string | undefined> | undefined;

export async function readOrganizationMembershipsRevisionWithService(
  userId: string,
): Promise<string> {
  // Lazy, like the authorization workflows: constructing the gateway has no
  // persistence side effects.
  const [runtimeModule, membershipsModule] = await Promise.all([
    import("../services/runtime"),
    import("../services/organizations/memberships"),
  ]);
  return membershipsModule.readOrganizationMembershipsRevision(
    runtimeModule.getDefaultApiServiceRuntime().db,
    userId,
  );
}

/**
 * Reads the socket user's membership revision for the acknowledgement of a
 * full declaration that named the revision its client holds.
 *
 * Ordering. The caller runs this on the declaring socket's own queue, so the
 * read starts after `WsEventRouter.open` indexed the socket by user: from then
 * on every `organization_memberships_changed` and `shared_with_you` published
 * for the user is routed to it. A change committed before the read is in the
 * revision; one committed after it publishes its hint to a socket that is
 * already routed. The read is its own statement, never part of the container
 * authorization query: tabs of one session share a running query, whose
 * snapshot can predate a later tab's socket.
 *
 * The read only spares the client a request, so it never fails or stalls the
 * declaration: a failed or slow read yields no revision and the client reads
 * the list over HTTP.
 */
/**
 * Runs an optional read that only spares the client an HTTP request under a
 * tight deadline, reporting failures and returning `undefined` on error or
 * timeout so declarations never fail or stall.
 */
export async function readOptionalWithinDeadline<T>(
  read: () => Promise<T | undefined>,
  timeoutMs: number,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(read),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } catch (error) {
    reportBackgroundFailure(error, "websocket.operation");
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export function createDeclaredMembershipsRevisionReader(
  read: ReadOrganizationMembershipsRevision,
  timeoutMs: number,
): ReadDeclaredMembershipsRevision {
  // Only a full declaration that is acknowledged and names a revision asks.
  // Every other declaration proceeds without waiting a turn.
  return (ws, declaration) =>
    declaration.kind === "replace" &&
    declaration.declarationId &&
    declaration.organizationMembershipsRevision !== undefined
      ? readOptionalWithinDeadline(() => read(ws.data.userId), timeoutMs)
      : undefined;
}
