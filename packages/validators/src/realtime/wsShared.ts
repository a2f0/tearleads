import { z } from "zod";
import { OrganizationReadModelEncodedCursorSchema } from "../organizationReadModelCursor";

export const MAX_WS_DECLARATION_ID_LENGTH = 128;

/**
 * Lifetime of a single-use websocket upgrade ticket. `POST /auth/verify`
 * returns one for the first connect after login; later connects mint their own
 * through `POST /auth/ws-ticket`.
 */
export const WS_TICKET_TTL_SECONDS = 60;

export const wsDeclarationIdSchema = z
  .string()
  .min(1)
  .max(MAX_WS_DECLARATION_ID_LENGTH);

/**
 * Bound on an organization memberships revision: the opaque token
 * `GET /organization-memberships` returns beside the list. A client that holds
 * one names it on its `known_containers` declaration, and the acknowledgement
 * answers with the user's current one. A value outside the bound reads as
 * absent on both sides instead of failing the frame, so the client falls back
 * to reading the list.
 */
export const MAX_ORGANIZATION_MEMBERSHIPS_REVISION_LENGTH = 128;

export const wsOrganizationMembershipsRevisionSchema = z
  .string()
  .min(1)
  .max(MAX_ORGANIZATION_MEMBERSHIPS_REVISION_LENGTH)
  .optional()
  .catch(undefined);

/**
 * Bound on an organization read-model cursor carried on `known_organizations`
 * and its acknowledgement. A value outside the wire shape reads as absent on
 * both sides instead of failing the frame, so the client falls back to reading
 * the feed over HTTP.
 */
export const wsOrganizationReadModelCursorSchema =
  OrganizationReadModelEncodedCursorSchema.optional().catch(undefined);

export function parseWsJson<Schema extends z.ZodType>(
  schema: Schema,
  rawMessage: string,
): z.output<Schema> | null {
  let value: unknown;
  try {
    value = JSON.parse(rawMessage);
  } catch {
    return null;
  }
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
