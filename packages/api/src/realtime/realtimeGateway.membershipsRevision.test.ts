import { expect, test } from "bun:test";
import {
  db,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import type { ServerWebSocket } from "bun";
import { createOwnedTree } from "../../test/helpers/containers/ownedContainerTree";
import { readOrganizationMembershipsRevision } from "../services/organizations/memberships";
import type { VerifiedContainerInterest } from "./containerInterestTypes";
import { createRealtimeGateway } from "./realtimeGateway";
import type { WebSocketTicketIdentity } from "./wsIdentity";

const CONTAINER_ID = "00000000-0000-4000-8000-000000000001";
const USER_ID = "00000000-0000-4000-8000-00000000000a";

type Frame = Record<string, unknown>;

function openSocket(sessionId = "session-a") {
  const frames: Frame[] = [];
  const socket = {
    close: () => undefined,
    data: { sessionId, userId: USER_ID },
    send(message: string) {
      frames.push(JSON.parse(message) as Frame);
    },
  } as unknown as ServerWebSocket<WebSocketTicketIdentity>;
  return { frames, socket };
}

function proofs(ids: readonly string[]): VerifiedContainerInterest[] {
  return ids.map((containerId) => ({
    containerId,
    pathContainerIds: [containerId],
    principalKeys: [],
  }));
}

function declaration(
  declarationId: string,
  organizationMembershipsRevision?: unknown,
  type = "known_containers",
): string {
  return JSON.stringify({
    type,
    containerIds: [CONTAINER_ID],
    declarationId,
    ...(organizationMembershipsRevision === undefined
      ? {}
      : { organizationMembershipsRevision }),
  });
}

function acknowledgement(
  declarationId: string,
  organizationMembershipsRevision?: string,
): Frame {
  return {
    type: "known_containers_ack",
    containerIds: [CONTAINER_ID],
    declarationId,
    ...(organizationMembershipsRevision === undefined
      ? {}
      : { organizationMembershipsRevision }),
  };
}

test("a declaration naming a revision is acknowledged with the current one, read while the socket already receives the user's hints", async () => {
  const order: string[] = [];
  const { frames, socket } = openSocket();
  const gateway = createRealtimeGateway({
    authorizeContainerAccess: async (_userId, ids) => {
      order.push("authorize");
      return proofs(ids);
    },
    readOrganizationMembershipsRevision: async (userId) => {
      order.push(`read:${userId}`);
      // A membership change that commits after this read publishes its hint
      // now: the declaring socket must already be routed for its user.
      await gateway.publish(
        JSON.stringify({ type: "organization_memberships_changed", userId }),
      );
      return "revision-current";
    },
    subscribe: () => () => undefined,
  });

  gateway.websocket.open(socket);
  await gateway.websocket.message(socket, declaration("d-1", "revision-held"));

  expect(order).toEqual([`read:${USER_ID}`, "authorize"]);
  expect(frames).toEqual([
    { type: "organization_memberships_changed", userId: USER_ID },
    acknowledgement("d-1", "revision-current"),
  ]);
  gateway.stop();
});

test("a tab that joins another tab's running authorization still reads its own revision after it opened", async () => {
  const first = openSocket();
  const second = openSocket();
  const authorization = Promise.withResolvers<void>();
  let authorizations = 0;
  let started: (() => void) | undefined;
  let revision = "revision-before-second-tab";
  const gateway = createRealtimeGateway({
    authorizeContainerAccess: async (_userId, ids) => {
      authorizations += 1;
      started?.();
      await authorization.promise;
      return proofs(ids);
    },
    readOrganizationMembershipsRevision: async () => revision,
    subscribe: () => () => undefined,
  });

  gateway.websocket.open(first.socket);
  const firstDeclared = gateway.websocket.message(
    first.socket,
    declaration("d-1", "revision-held"),
  );
  const authorizationStarted = Promise.withResolvers<void>();
  started = authorizationStarted.resolve;
  await authorizationStarted.promise;

  // The list changes while the shared query runs and before the second tab
  // has a socket: no hint for that change can reach the second tab.
  revision = "revision-after-change";
  gateway.websocket.open(second.socket);
  const secondDeclared = gateway.websocket.message(
    second.socket,
    declaration("d-2", "revision-held"),
  );
  // Let the second declaration read its revision and join the running query.
  await new Promise((resolve) => setTimeout(resolve, 5));
  authorization.resolve();
  await Promise.all([firstDeclared, secondDeclared]);

  expect(authorizations).toBe(1);
  expect(first.frames).toEqual([
    acknowledgement("d-1", "revision-before-second-tab"),
  ]);
  expect(second.frames).toEqual([
    acknowledgement("d-2", "revision-after-change"),
  ]);
  gateway.stop();
});

test("only an acknowledged full declaration that names a revision reads one", async () => {
  const { frames, socket } = openSocket();
  let reads = 0;
  const gateway = createRealtimeGateway({
    authorizeContainerAccess: async (_userId, ids) => proofs(ids),
    readOrganizationMembershipsRevision: async () => {
      reads += 1;
      return "revision-current";
    },
    subscribe: () => () => undefined,
  });

  gateway.websocket.open(socket);
  // A client holding no revision: the acknowledgement carries none, and the
  // client reads the list over HTTP.
  await gateway.websocket.message(socket, declaration("d-1"));
  // A malformed revision reads as absent.
  await gateway.websocket.message(socket, declaration("d-2", ""));
  // Incremental declarations never ask.
  await gateway.websocket.message(
    socket,
    declaration("d-3", "revision-held", "known_containers.add"),
  );
  await gateway.websocket.message(
    socket,
    declaration("d-4", "revision-held", "known_containers.remove"),
  );
  // Nothing acknowledges an undeclared id, so nothing could carry the answer.
  await gateway.websocket.message(
    socket,
    JSON.stringify({
      type: "known_containers",
      containerIds: [CONTAINER_ID],
      organizationMembershipsRevision: "revision-held",
    }),
  );

  expect(reads).toBe(0);
  expect(frames).toEqual([
    acknowledgement("d-1"),
    acknowledgement("d-2"),
    acknowledgement("d-3"),
    acknowledgement("d-4"),
  ]);
  gateway.stop();
});

test("a failed or stalled revision read still acknowledges, with no revision", async () => {
  const { frames, socket } = openSocket();
  let closed = false;
  socket.close = () => {
    closed = true;
  };
  const stalled = Promise.withResolvers<string>();
  const outcomes: Array<() => Promise<string>> = [
    () => Promise.reject(new Error("database unavailable")),
    () => stalled.promise,
  ];
  const gateway = createRealtimeGateway({
    authorizeContainerAccess: async (_userId, ids) => proofs(ids),
    containerAuthorizationTimeoutMs: 20,
    readOrganizationMembershipsRevision: () => {
      const next = outcomes.shift();
      if (!next) throw new Error("Unexpected revision read");
      return next();
    },
    subscribe: () => () => undefined,
  });

  gateway.websocket.open(socket);
  await gateway.websocket.message(socket, declaration("d-1", "revision-held"));
  await gateway.websocket.message(socket, declaration("d-2", "revision-held"));
  stalled.resolve("revision-too-late");

  expect(outcomes).toEqual([]);
  expect(closed).toBe(false);
  expect(frames).toEqual([acknowledgement("d-1"), acknowledgement("d-2")]);
  gateway.stop();
});

test("naming a revision costs the hub's declaration pass exactly one statement", async () => {
  const tree = await createOwnedTree(0);
  try {
    const frames: Frame[] = [];
    const socket = {
      close: () => undefined,
      data: { sessionId: "session-budget", userId: tree.owner.userId },
      send(message: string) {
        frames.push(JSON.parse(message) as Frame);
      },
    } as unknown as ServerWebSocket<WebSocketTicketIdentity>;
    // The production authorization and the production revision read.
    const gateway = createRealtimeGateway({ subscribe: () => () => undefined });
    gateway.websocket.open(socket);
    const statementsOf = async (
      declarationId: string,
      organizationMembershipsRevision?: string,
    ): Promise<number> => {
      const counter = { statements: 0 };
      await withDatabaseStatementCounter(counter, () =>
        gateway.websocket.message(
          socket,
          JSON.stringify({
            type: "known_containers",
            containerIds: [tree.rootId],
            declarationId,
            ...(organizationMembershipsRevision === undefined
              ? {}
              : { organizationMembershipsRevision }),
          }),
        ),
      );
      return counter.statements;
    };

    // The first pass may verify in full; later ones read stored markers.
    await statementsOf("d-warm");
    const withoutRevision = await statementsOf("d-1");
    const withRevision = await statementsOf("d-2", "revision-held");

    expect(withRevision).toBe(withoutRevision + 1);
    expect(frames.at(-2)).toEqual({
      type: "known_containers_ack",
      containerIds: [tree.rootId],
      declarationId: "d-1",
    });
    expect(frames.at(-1)).toEqual({
      type: "known_containers_ack",
      containerIds: [tree.rootId],
      declarationId: "d-2",
      organizationMembershipsRevision:
        await readOrganizationMembershipsRevision(db, tree.owner.userId),
    });
    gateway.stop();
  } finally {
    tree.close();
  }
}, 30_000);
