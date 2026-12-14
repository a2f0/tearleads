import {
  parseWsServerMessage,
  type WsInvalidationHint,
  type WsServerMessage,
} from "@tearleads/validators/realtime";

/**
 * Route one incoming frame through the shared schema-derived server-message
 * union. Malformed and unknown frames fail closed and are dropped.
 */
export function routeIncomingWsMessage(
  rawData: string,
  handlers: {
    onContainerInterestAcknowledged: (
      declarationId: string,
      containerIds: string[],
      organizationMembershipsRevision: string | undefined,
    ) => void;
    onMessage?: ((message: WsServerMessage) => void) | undefined;
    onOrganizationInterestAcknowledged: (
      declarationId: string,
      organizationId: string | null,
      authorized: boolean,
    ) => void;
    onOrganizationReadModelChanged: (
      organizationId: string,
      cursor: string,
    ) => void;
    onOrganizationReadModelAccessRevoked: (organizationId: string) => void;
    onOrganizationMembershipsChanged: () => void;
    onResyncRequired: (containerIds: readonly string[]) => void;
    onSharedWithYou: () => void;
    onServerEvent: (event: WsInvalidationHint) => void;
    onUnrecognized?: (() => void) | undefined;
  },
): void {
  const message = parseWsServerMessage(rawData);
  if (!message) {
    handlers.onUnrecognized?.();
    return;
  }
  handlers.onMessage?.(message);

  switch (message.type) {
    case "known_containers_ack":
      handlers.onContainerInterestAcknowledged(
        message.declarationId,
        message.containerIds,
        message.organizationMembershipsRevision,
      );
      return;
    case "known_organizations_ack":
      handlers.onOrganizationInterestAcknowledged(
        message.declarationId,
        message.organizationId,
        message.authorized,
      );
      return;
    case "resync_required":
      handlers.onResyncRequired(message.containerIds);
      return;
    case "organization_read_model_changed":
      handlers.onOrganizationReadModelChanged(
        message.organizationId,
        message.cursor,
      );
      return;
    case "organization_read_model_access_revoked":
      handlers.onOrganizationReadModelAccessRevoked(message.organizationId);
      return;
    // The share carries no container id (the recipient does not know the
    // container yet, so it is routed by user, not interest); the client reacts
    // by re-listing root containers.
    case "shared_with_you":
      handlers.onSharedWithYou();
      return;
    // Another of this user's clients changed their organization memberships
    // (for example paused one); re-read the list and apply it here.
    case "organization_memberships_changed":
      handlers.onOrganizationMembershipsChanged();
      return;
    default:
      handlers.onServerEvent(message);
  }
}
