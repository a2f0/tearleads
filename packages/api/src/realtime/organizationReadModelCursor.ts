import { readOptionalWithinDeadline } from "./organizationMembershipsRevision";
import type { OrganizationInterestDeclaration } from "./wsOrganizationRouting";

/** The committed read-model cursor of one organization, as `GET /organizations/:id/read-model` returns it. */
export type ReadOrganizationReadModelCursor = (
  organizationId: string,
) => Promise<string | undefined>;

/**
 * The cursor an authorized organization declaration's acknowledgement carries.
 * Undefined, at once or once the read settles, when it carries none and the
 * client reconciles over HTTP as before.
 */
export type ReadDeclaredOrganizationReadModelCursor = (
  declaration: OrganizationInterestDeclaration,
) => Promise<string | undefined> | undefined;

export async function readOrganizationReadModelCursorWithService(
  organizationId: string,
): Promise<string | undefined> {
  // Lazy, like the authorization workflows: constructing the gateway has no
  // persistence side effects.
  const [runtimeModule, orgManagerModule] = await Promise.all([
    import("../services/runtime"),
    import("../services/organizations/orgManager"),
  ]);
  return orgManagerModule.readOrganizationReadModelCursor(
    runtimeModule.getDefaultApiServiceRuntime().db,
    organizationId,
  );
}

/**
 * Reads an organization's current committed read-model cursor for the
 * acknowledgement of an authorized `known_organizations` declaration that named
 * the cursor its client holds.
 *
 * Ordering. The caller runs this strictly after `applyAuthorizedState` indexed
 * the socket in `WsOrganizationRouter`: from then on every
 * `organization_read_model_changed` committed after the read routes to this
 * socket, and every commit before the read is reflected in the returned cursor.
 *
 * The read only spares the client an HTTP request, so it never fails or stalls
 * the acknowledgement: a failed or slow read yields no cursor and the client
 * reconciles over HTTP.
 */
export function createDeclaredOrganizationReadModelCursorReader(
  read: ReadOrganizationReadModelCursor,
  timeoutMs: number,
): ReadDeclaredOrganizationReadModelCursor {
  return (declaration) => {
    const { organizationId, readModelCursor } = declaration;
    return organizationId !== null && readModelCursor !== undefined
      ? readOptionalWithinDeadline(() => read(organizationId), timeoutMs)
      : undefined;
  };
}
