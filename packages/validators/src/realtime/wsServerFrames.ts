import { z } from "zod";
import { OrganizationReadModelEncodedCursorSchema } from "../organizationReadModelCursor";
import { uuidV4StringSchema } from "../schema";
import {
  type WsInvalidationHint,
  WsInvalidationHintSchema,
} from "./wsInvalidationHints";
import {
  parseWsJson,
  wsDeclarationIdSchema,
  wsOrganizationMembershipsRevisionSchema,
  wsOrganizationReadModelCursorSchema,
} from "./wsShared";

/**
 * Server→client websocket control frames: connection/interest lifecycle and
 * resync signals, as opposed to the invalidation hints that fan out interest-
 * routed server events. Together with the hints they form the complete set of
 * frames a client may receive; anything else fails closed on both sides.
 */

// A socket opens with no container interest. The acknowledgement of its first
// authoritative declaration is the client's ordering barrier for closing the
// lossy reconnect interval. `organizationMembershipsRevision` is the revision
// of the socket user's own membership list, read after the socket began
// receiving that user's hints; it is present only when the declaration named
// the revision its client holds. Without it the client reads the list.
export const WsKnownContainersAckFrameSchema = z.object({
  type: z.literal("known_containers_ack"),
  containerIds: z.array(z.string().min(1)),
  declarationId: wsDeclarationIdSchema,
  organizationMembershipsRevision: wsOrganizationMembershipsRevisionSchema,
});

export const WsKnownOrganizationsAckFrameSchema = z.object({
  type: z.literal("known_organizations_ack"),
  declarationId: wsDeclarationIdSchema,
  organizationId: uuidV4StringSchema.nullable(),
  authorized: z.boolean(),
  readModelCursor: wsOrganizationReadModelCursorSchema,
});

// A container's access changed; the client must reconcile it over HTTP and, if
// still authorized, re-declare interest.
export const WsResyncRequiredFrameSchema = z.object({
  type: z.literal("resync_required"),
  containerIds: z.array(z.string().min(1)).min(1),
});

// The committed read-model cursor lets a client skip the read when it already
// applied that cursor. Only the organization audience, which reads the same
// cursor as `nextCursor` over HTTP, receives it.
export const WsOrganizationReadModelChangedFrameSchema = z.object({
  type: z.literal("organization_read_model_changed"),
  organizationId: uuidV4StringSchema,
  cursor: OrganizationReadModelEncodedCursorSchema,
});

export const WsOrganizationReadModelAccessRevokedFrameSchema = z.object({
  type: z.literal("organization_read_model_access_revoked"),
  organizationId: uuidV4StringSchema,
});

export const WsServerControlFrameSchema = z.discriminatedUnion("type", [
  WsKnownContainersAckFrameSchema,
  WsKnownOrganizationsAckFrameSchema,
  WsResyncRequiredFrameSchema,
  WsOrganizationReadModelChangedFrameSchema,
  WsOrganizationReadModelAccessRevokedFrameSchema,
]);

export type WsServerControlFrame = z.infer<typeof WsServerControlFrameSchema>;

export const WsServerMessageSchema = z.discriminatedUnion("type", [
  ...WsServerControlFrameSchema.options,
  ...WsInvalidationHintSchema.options,
]);

export type WsServerMessage = WsServerControlFrame | WsInvalidationHint;

/** The single typed egress: the server cannot serialize an undeclared frame. */
export function serializeWsServerMessage(message: WsServerMessage): string {
  return JSON.stringify(message);
}

/** Malformed and unknown-tag server frames fail closed to null. */
export function parseWsServerMessage(
  rawMessage: string,
): WsServerMessage | null {
  return parseWsJson(WsServerMessageSchema, rawMessage);
}
