import { describe, expect, test } from "bun:test";
import {
  createMswEventRouter,
  type MswSocketClient,
} from "../../test/helpers/msw/eventRouter";

const ORGANIZATION_A = "11111111-1111-4111-8111-111111111111";
const ORGANIZATION_B = "22222222-2222-4222-8222-222222222222";
const USER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CONTAINER_A = "33333333-3333-4333-8333-333333333333";
const CURSOR = "eyJ2ZXJzaW9uIjo2fQ";

class FakeSocketClient implements MswSocketClient {
  readonly sent: string[] = [];
  readonly url: string;
  private readonly listeners = new Map<
    "close" | "message",
    Array<(event: { data?: unknown }) => void>
  >();

  constructor(ticket: string) {
    this.url = `ws://localhost/events?ticket=${ticket}`;
  }

  addEventListener(
    type: "close" | "message",
    listener: (event: { data?: unknown }) => void,
  ): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  close(): void {
    for (const listener of this.listeners.get("close") ?? []) {
      listener({});
    }
  }

  message(value: Record<string, unknown>): void {
    const event = { data: JSON.stringify(value) };
    for (const listener of this.listeners.get("message") ?? []) {
      listener(event);
    }
  }

  send(data: string): void {
    this.sent.push(data);
  }
}

function parsedMessages(client: FakeSocketClient): unknown[] {
  return client.sent.map((message) => JSON.parse(message) as unknown);
}

function connect(
  router: ReturnType<typeof createMswEventRouter>,
  ticket: string,
): FakeSocketClient {
  const client = new FakeSocketClient(ticket);
  router.handleConnection(client);
  client.sent.length = 0;
  return client;
}

function declareOrganization(
  client: FakeSocketClient,
  organizationIds: string[],
): void {
  client.message({
    type: "known_organizations",
    declarationId: `declaration-${client.sent.length + 1}`,
    organizationIds,
  });
}

describe("MSW organization event routing", () => {
  test("routes a minimal author echo only through interest and audience", async () => {
    const router = createMswEventRouter({
      resolveTicketIdentity: async (ticket) => {
        if (ticket === "alice") {
          return { sessionId: "shared-session", userId: USER_A };
        }
        if (ticket === "alice-peer") {
          return { sessionId: "other-session", userId: USER_A };
        }
        return { sessionId: "bob-session", userId: USER_B };
      },
    });
    const author = connect(router, "alice");
    const otherSession = connect(router, "alice-peer");
    const excluded = connect(router, "bob");
    const otherOrganization = connect(router, "alice");
    declareOrganization(author, [ORGANIZATION_A]);
    declareOrganization(otherSession, [ORGANIZATION_A]);
    declareOrganization(excluded, [ORGANIZATION_A]);
    declareOrganization(otherOrganization, [ORGANIZATION_B]);
    author.sent.length = 0;
    otherSession.sent.length = 0;
    excluded.sent.length = 0;
    otherOrganization.sent.length = 0;

    await router.publish({
      type: "organization_read_model_changed",
      organizationId: ORGANIZATION_A,
      cursor: CURSOR,
      recipientUserIds: [USER_A],
      internalOnly: "must not reach clients",
    });

    for (const socket of [author, otherSession]) {
      expect(parsedMessages(socket)).toEqual([
        {
          type: "organization_read_model_changed",
          organizationId: ORGANIZATION_A,
          cursor: CURSOR,
        },
      ]);
    }
    expect(parsedMessages(excluded)).toEqual([
      {
        type: "organization_read_model_access_revoked",
        organizationId: ORGANIZATION_A,
      },
    ]);
    expect(otherOrganization.sent).toEqual([]);
    router.clear();
  });

  test("notifies audience loss once and resumes after re-inclusion", async () => {
    const router = createMswEventRouter({
      resolveTicketIdentity: async () => ({
        sessionId: "alice-session",
        userId: USER_A,
      }),
    });
    const alice = connect(router, "alice");
    declareOrganization(alice, [ORGANIZATION_A]);
    alice.sent.length = 0;
    const publishTo = (recipientUserIds: string[]) =>
      router.publish({
        type: "organization_read_model_changed",
        organizationId: ORGANIZATION_A,
        cursor: CURSOR,
        recipientUserIds,
      });

    await publishTo([USER_A]);
    await publishTo([USER_B]);
    await publishTo([USER_B]);
    await publishTo([USER_A]);
    await publishTo([USER_B]);

    expect(parsedMessages(alice)).toEqual([
      {
        type: "organization_read_model_changed",
        organizationId: ORGANIZATION_A,
        cursor: CURSOR,
      },
      {
        type: "organization_read_model_access_revoked",
        organizationId: ORGANIZATION_A,
      },
      {
        type: "organization_read_model_changed",
        organizationId: ORGANIZATION_A,
        cursor: CURSOR,
      },
      {
        type: "organization_read_model_access_revoked",
        organizationId: ORGANIZATION_A,
      },
    ]);
    router.clear();
  });

  test("replaces organization interest and rejects malformed audiences", async () => {
    const router = createMswEventRouter({
      resolveTicketIdentity: async () => ({
        sessionId: "alice-session",
        userId: USER_A,
      }),
    });
    const alice = connect(router, "alice");
    declareOrganization(alice, [ORGANIZATION_A]);
    declareOrganization(alice, [ORGANIZATION_A, ORGANIZATION_B]);
    declareOrganization(alice, [ORGANIZATION_B]);
    alice.sent.length = 0;

    await router.publish({
      type: "organization_read_model_changed",
      organizationId: ORGANIZATION_A,
      cursor: CURSOR,
      recipientUserIds: [USER_A],
    });
    await router.publish({
      type: "organization_read_model_changed",
      organizationId: ORGANIZATION_B,
      cursor: CURSOR,
      recipientUserIds: ["not-a-user-id"],
    });

    expect(alice.sent).toEqual([]);
    router.clear();
  });

  test("acknowledges only strict organization declarations after indexing", async () => {
    const router = createMswEventRouter({
      resolveTicketIdentity: async () => ({
        sessionId: "alice-session",
        userId: USER_A,
      }),
    });
    const alice = connect(router, "alice");

    alice.message({
      type: "known_organizations",
      organizationIds: [ORGANIZATION_A],
    });
    alice.message({
      type: "known_organizations",
      declarationId: "x".repeat(129),
      organizationIds: [ORGANIZATION_A],
    });
    alice.message({
      type: "known_organizations",
      declarationId: "declaration-1",
      organizationIds: [ORGANIZATION_A],
    });

    expect(parsedMessages(alice)).toEqual([
      {
        type: "known_organizations_ack",
        authorized: true,
        declarationId: "declaration-1",
        organizationId: ORGANIZATION_A,
      },
    ]);

    alice.sent.length = 0;
    await router.publish({
      type: "organization_read_model_changed",
      organizationId: ORGANIZATION_A,
      cursor: CURSOR,
      recipientUserIds: [USER_A],
    });
    expect(parsedMessages(alice)).toEqual([
      {
        type: "organization_read_model_changed",
        organizationId: ORGANIZATION_A,
        cursor: CURSOR,
      },
    ]);
    router.clear();
  });

  test("keeps existing container interest routing intact", async () => {
    const router = createMswEventRouter();
    const client = connect(router, "anonymous");
    client.message({
      type: "known_containers.add",
      containerIds: [CONTAINER_A],
    });

    await router.publish({
      type: "document_changed",
      containerId: CONTAINER_A,
    });

    expect(parsedMessages(client)).toEqual([
      { type: "document_changed", containerId: CONTAINER_A },
    ]);
    router.clear();
  });

  test("routes descendant document and container hints by subtree root and strips path metadata", async () => {
    const router = createMswEventRouter();
    const rootClient = connect(router, "anonymous");
    const childId = "44444444-4444-4444-8444-444444444444";
    const otherRoot = "55555555-5555-4555-8555-555555555555";
    rootClient.message({
      type: "known_containers",
      containerIds: [CONTAINER_A],
    });

    await router.publish({
      type: "document_update_created",
      containerIds: [childId, otherRoot],
      containerPaths: {
        [childId]: [CONTAINER_A, childId],
        [otherRoot]: [otherRoot],
      },
      documentId: "doc-1",
      updateIds: ["u-1"],
    });
    await router.publish({
      type: "container_mutation_created",
      containerId: childId,
      parentId: otherRoot,
      previousParentId: CONTAINER_A,
      ancestorIds: [otherRoot],
      previousAncestorIds: [CONTAINER_A],
      eventType: "container.move",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    await router.publish({
      type: "container_deleted",
      containerId: childId,
      parentId: CONTAINER_A,
      ancestorIds: [CONTAINER_A],
    });

    expect(parsedMessages(rootClient)).toEqual([
      {
        type: "document_update_created",
        containerIds: [childId],
        documentId: "doc-1",
        updateIds: ["u-1"],
      },
      {
        type: "container_children_changed",
        containerIds: [CONTAINER_A],
      },
      {
        type: "container_children_changed",
        containerIds: [CONTAINER_A],
      },
    ]);
    router.clear();
  });
});

describe("MSW memberships revision", () => {
  test("answers a declared revision as the hub does: read first, for the socket's user, on a routed socket", async () => {
    const reads: string[] = [];
    const router = createMswEventRouter({
      readOrganizationMembershipsRevision: async (userId) => {
        reads.push(userId);
        // A change committing after this read publishes its hint now.
        await router.publish({
          type: "organization_memberships_changed",
          userId,
        });
        return "revision-current";
      },
      resolveTicketIdentity: async () => ({
        sessionId: "alice-session",
        userId: USER_A,
      }),
    });
    const alice = connect(router, "alice");
    const declare = (declaration: Record<string, unknown>): void =>
      alice.message({ containerIds: [CONTAINER_A], ...declaration });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    declare({
      type: "known_containers",
      declarationId: "d-1",
      organizationMembershipsRevision: "revision-held",
    });
    expect(alice.sent).toEqual([]);
    await settle();
    expect(reads).toEqual([USER_A]);
    expect(parsedMessages(alice)).toEqual([
      { type: "organization_memberships_changed", userId: USER_A },
      {
        type: "known_containers_ack",
        containerIds: [CONTAINER_A],
        declarationId: "d-1",
        organizationMembershipsRevision: "revision-current",
      },
    ]);

    // Nothing else asks: no revision, an incremental declaration, or one the
    // hub would read as absent.
    alice.sent.length = 0;
    declare({ type: "known_containers", declarationId: "d-2" });
    declare({
      type: "known_containers.add",
      declarationId: "d-3",
      organizationMembershipsRevision: "revision-held",
    });
    declare({
      type: "known_containers",
      declarationId: "d-4",
      organizationMembershipsRevision: "x".repeat(129),
    });
    await settle();
    expect(reads).toEqual([USER_A]);
    expect(parsedMessages(alice)).toEqual(
      ["d-2", "d-3", "d-4"].map((declarationId) => ({
        type: "known_containers_ack",
        containerIds: [CONTAINER_A],
        declarationId,
      })),
    );
    router.clear();
  });

  test("a failed read, or a router given no reader, acknowledges without a revision", async () => {
    const identity = async () => ({
      sessionId: "alice-session",
      userId: USER_A,
    });
    for (const router of [
      createMswEventRouter({
        readOrganizationMembershipsRevision: () =>
          Promise.reject(new Error("database unavailable")),
        resolveTicketIdentity: identity,
      }),
      createMswEventRouter({ resolveTicketIdentity: identity }),
    ]) {
      const alice = connect(router, "alice");
      alice.message({
        type: "known_containers",
        containerIds: [CONTAINER_A],
        declarationId: "d-1",
        organizationMembershipsRevision: "revision-held",
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(parsedMessages(alice)).toEqual([
        {
          type: "known_containers_ack",
          containerIds: [CONTAINER_A],
          declarationId: "d-1",
        },
      ]);
      router.clear();
    }
  });
});
