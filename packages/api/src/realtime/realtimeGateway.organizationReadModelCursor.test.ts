import { expect, test } from "bun:test";
import {
  db,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import type { ServerWebSocket } from "bun";
import { createOwnedTree } from "../../test/helpers/containers/ownedContainerTree";
import { readOrganizationReadModelCursor } from "../services/organizations/orgManager";
import { encodeOrganizationReadModelCursor } from "../workflows/organizations/readModel/readModelCursor";
import { createRealtimeGateway } from "./realtimeGateway";
import type { WebSocketTicketIdentity } from "./wsIdentity";

const ORG_ID = "00000000-0000-4000-8000-000000000011";
const OTHER_ORG_ID = "00000000-0000-4000-8000-000000000022";
const USER_ID = "00000000-0000-4000-8000-00000000000a";

type Frame = Record<string, unknown>;

function openSocket(sessionId = "session-org-cursor", userId = USER_ID) {
  const frames: Frame[] = [];
  const socket = {
    close: () => undefined,
    data: { sessionId, userId },
    send(message: string) {
      frames.push(JSON.parse(message) as Frame);
    },
  } as unknown as ServerWebSocket<WebSocketTicketIdentity>;
  return { frames, socket };
}

function orgDeclaration(
  declarationId: string,
  organizationIds: readonly string[],
  readModelCursor?: unknown,
): string {
  return JSON.stringify({
    type: "known_organizations",
    declarationId,
    organizationIds,
    ...(readModelCursor === undefined ? {} : { readModelCursor }),
  });
}

function orgAck(
  declarationId: string,
  organizationId: string | null,
  authorized: boolean,
  readModelCursor?: string,
): Frame {
  return {
    type: "known_organizations_ack",
    declarationId,
    organizationId,
    authorized,
    ...(readModelCursor === undefined ? {} : { readModelCursor }),
  };
}

test("an authorized declaration naming readModelCursor reads the cursor after indexing the socket", async () => {
  const order: string[] = [];
  const heldCursor = encodeOrganizationReadModelCursor(ORG_ID, 3n);
  const currentCursor = encodeOrganizationReadModelCursor(ORG_ID, 4n);
  const nextCursor = encodeOrganizationReadModelCursor(ORG_ID, 5n);
  const { frames, socket } = openSocket();
  const gateway = createRealtimeGateway({
    authorizeOrganizationAccess: async (_userId, organizationId) => {
      order.push(`authorize:${organizationId}`);
      return true;
    },
    readOrganizationReadModelCursor: async (organizationId) => {
      order.push(`read:${organizationId}`);
      // Any change committed after indexing routes to this socket with no gap.
      await gateway.publish(
        JSON.stringify({
          type: "organization_read_model_changed",
          organizationId,
          cursor: nextCursor,
          recipientUserIds: [USER_ID],
        }),
      );
      return currentCursor;
    },
    subscribe: () => () => undefined,
  });

  gateway.websocket.open(socket);
  await gateway.websocket.message(
    socket,
    orgDeclaration("d-1", [ORG_ID], heldCursor),
  );

  expect(order).toEqual([`authorize:${ORG_ID}`, `read:${ORG_ID}`]);
  expect(frames).toEqual([
    {
      type: "organization_read_model_changed",
      organizationId: ORG_ID,
      cursor: nextCursor,
    },
    orgAck("d-1", ORG_ID, true, currentCursor),
  ]);
  gateway.stop();
});

test("cursor reads are skipped for omitted, malformed, cleared, or unauthorized declarations", async () => {
  const { frames, socket } = openSocket();
  const heldCursor = encodeOrganizationReadModelCursor(ORG_ID, 1n);
  let reads = 0;
  let allow = true;
  const gateway = createRealtimeGateway({
    authorizeOrganizationAccess: async () => allow,
    readOrganizationReadModelCursor: async () => {
      reads += 1;
      return heldCursor;
    },
    subscribe: () => () => undefined,
  });

  gateway.websocket.open(socket);
  await gateway.websocket.message(socket, orgDeclaration("d-1", [ORG_ID]));
  await gateway.websocket.message(socket, orgDeclaration("d-2", [ORG_ID], ""));
  await gateway.websocket.message(
    socket,
    orgDeclaration("d-3", [ORG_ID], "not base64!"),
  );
  await gateway.websocket.message(
    socket,
    orgDeclaration("d-4", [], heldCursor),
  );
  allow = false;
  await gateway.websocket.message(
    socket,
    orgDeclaration("d-5", [ORG_ID], heldCursor),
  );

  expect(reads).toBe(0);
  expect(frames).toEqual([
    orgAck("d-1", ORG_ID, true),
    orgAck("d-2", ORG_ID, true),
    orgAck("d-3", ORG_ID, true),
    orgAck("d-4", null, true),
    orgAck("d-5", ORG_ID, false),
  ]);
  gateway.stop();
});

test("a failed or stalled cursor read still acknowledges without closing the socket", async () => {
  const { frames, socket } = openSocket();
  let closed = false;
  socket.close = () => {
    closed = true;
  };
  const heldCursor = encodeOrganizationReadModelCursor(ORG_ID, 1n);
  const stalled = Promise.withResolvers<string | undefined>();
  const outcomes: Array<() => Promise<string | undefined>> = [
    () => Promise.reject(new Error("database unavailable")),
    () => stalled.promise,
  ];
  const gateway = createRealtimeGateway({
    authorizeOrganizationAccess: async () => true,
    organizationAuthorizationTimeoutMs: 25,
    readOrganizationReadModelCursor: () => {
      const next = outcomes.shift();
      if (!next) throw new Error("Unexpected cursor read");
      return next();
    },
    subscribe: () => () => undefined,
  });

  gateway.websocket.open(socket);
  await gateway.websocket.message(
    socket,
    orgDeclaration("d-1", [ORG_ID], heldCursor),
  );
  await gateway.websocket.message(
    socket,
    orgDeclaration("d-2", [ORG_ID], heldCursor),
  );
  stalled.resolve(heldCursor);

  expect(outcomes).toEqual([]);
  expect(closed).toBe(false);
  expect(frames).toEqual([
    orgAck("d-1", ORG_ID, true),
    orgAck("d-2", ORG_ID, true),
  ]);
  gateway.stop();
});

test("a superseded organization declaration suppresses the stale cursor acknowledgement", async () => {
  const { frames, socket } = openSocket();
  const firstCursor = encodeOrganizationReadModelCursor(ORG_ID, 2n);
  const secondCursor = encodeOrganizationReadModelCursor(OTHER_ORG_ID, 7n);
  const slowRead = Promise.withResolvers<string | undefined>();
  const slowStarted = Promise.withResolvers<void>();
  const gateway = createRealtimeGateway({
    authorizeOrganizationAccess: async () => true,
    readOrganizationReadModelCursor: async (organizationId) => {
      if (organizationId === ORG_ID) {
        slowStarted.resolve();
        return slowRead.promise;
      }
      return secondCursor;
    },
    subscribe: () => () => undefined,
  });

  gateway.websocket.open(socket);
  const first = gateway.websocket.message(
    socket,
    orgDeclaration("d-1", [ORG_ID], firstCursor),
  );
  await slowStarted.promise;
  await gateway.websocket.message(
    socket,
    orgDeclaration("d-2", [OTHER_ORG_ID], secondCursor),
  );
  slowRead.resolve(firstCursor);
  await first;

  expect(frames).toEqual([orgAck("d-2", OTHER_ORG_ID, true, secondCursor)]);
  gateway.stop();
});

test("naming readModelCursor costs the gateway pass one statement and returns the live cursor", async () => {
  const tree = await createOwnedTree(0);
  try {
    const { frames, socket } = openSocket(
      "session-org-budget",
      tree.owner.userId,
    );
    const gateway = createRealtimeGateway({ subscribe: () => () => undefined });
    gateway.websocket.open(socket);
    const heldCursor = encodeOrganizationReadModelCursor(
      tree.organizationId,
      0n,
    );
    const countPass = async (declarationId: string, cursor?: string) => {
      const counter = { statements: 0 };
      const msg = orgDeclaration(declarationId, [tree.organizationId], cursor);
      await withDatabaseStatementCounter(counter, () =>
        gateway.websocket.message(socket, msg),
      );
      return counter.statements;
    };

    await countPass("d-warm");
    const withoutCursor = await countPass("d-1");
    const withCursor = await countPass("d-2", heldCursor);

    expect(withCursor).toBe(withoutCursor + 1);
    expect(frames.at(-2)).toEqual(orgAck("d-1", tree.organizationId, true));
    expect(frames.at(-1)).toEqual(
      orgAck(
        "d-2",
        tree.organizationId,
        true,
        await readOrganizationReadModelCursor(db, tree.organizationId),
      ),
    );
    gateway.stop();
  } finally {
    tree.close();
  }
}, 30_000);
