import { expect } from "bun:test";
import {
  type WsConnection,
  WsEventRouter,
} from "../../../src/realtime/wsRouting";
import {
  applyContainerInterest,
  type FakeSocket,
  fakeSocket,
} from "../wsRouting";

export interface SocketSeed {
  readonly containerIds?: readonly string[];
  readonly sessionId?: string;
  readonly userId: string;
}

export function declareKnownContainers(
  router: WsEventRouter,
  ws: WsConnection,
  containerIds: readonly string[],
  type:
    | "known_containers"
    | "known_containers.add"
    | "known_containers.remove" = "known_containers",
) {
  return applyContainerInterest(
    router,
    ws,
    JSON.stringify({ type, containerIds }),
  );
}

export function createRouterFixture<const T extends readonly SocketSeed[]>(
  seeds: T,
): {
  readonly router: WsEventRouter;
  readonly sockets: { [K in keyof T]: FakeSocket };
} {
  const router = new WsEventRouter();
  const sockets = seeds.map((seed) => {
    const socket = fakeSocket(seed.userId, seed.sessionId);
    router.open(socket);
    if (seed.containerIds) {
      declareKnownContainers(router, socket, seed.containerIds);
    }
    return socket;
  }) as unknown as { [K in keyof T]: FakeSocket };
  return { router, sockets };
}

export function routeJsonEvent(
  router: WsEventRouter,
  event: Record<string, unknown>,
): void {
  router.routeServerEvent(JSON.stringify(event));
}

export function routeDocumentUpdateEvent(
  router: WsEventRouter,
  input: {
    readonly containerIds: readonly string[];
    readonly documentId?: string;
    readonly origin?: Record<string, unknown>;
    readonly updateIds?: readonly string[];
  },
): void {
  routeJsonEvent(router, {
    type: "document_update_created",
    containerIds: input.containerIds,
    documentId: input.documentId ?? "doc-1",
    updateIds: input.updateIds ?? ["update-1"],
    ...(input.origin ? { origin: input.origin } : {}),
  });
}

export function routeContainerCreateEvent(
  router: WsEventRouter,
  input: {
    readonly containerId: string;
    readonly origin?: Record<string, unknown>;
    readonly parentId: string;
    readonly updatedAt?: string;
  },
): void {
  routeJsonEvent(router, {
    type: "container_mutation_created",
    containerId: input.containerId,
    eventType: "container.create",
    parentId: input.parentId,
    updatedAt: input.updatedAt ?? "2026-06-22T00:00:00.000Z",
    ...(input.origin ? { origin: input.origin } : {}),
  });
}

export function parsedSentFrames(
  socket: FakeSocket,
): Array<Record<string, unknown>> {
  return socket.sent.map(
    (message) => JSON.parse(message) as Record<string, unknown>,
  );
}

export function declareAuthorizedOrganization(
  router: WsEventRouter,
  ws: WsConnection,
  organizationId: string | null,
  declarationId: string,
): void {
  const action = router.handleClientMessage(
    ws,
    JSON.stringify({
      type: "known_organizations",
      declarationId,
      organizationIds: organizationId ? [organizationId] : [],
    }),
  );
  expect(action).toEqual({
    declarationId,
    kind: "organization-replace",
    organizationId,
  });
  router.applyAuthorizedOrganizationInterest(ws, organizationId);
}
