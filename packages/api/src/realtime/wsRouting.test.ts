import { expect, test } from "bun:test";
import {
  createRouterFixture,
  routeContainerCreateEvent,
  routeDocumentUpdateEvent,
} from "../../test/helpers/realtime/wsRoutingFixtures";
import { C1, C2, documentEvent } from "../../test/helpers/wsRouting";

const CHILD = "00000000-0000-4000-8000-000000000003";
const PARENT = "00000000-0000-4000-8000-000000000005";
const SHARED = "00000000-0000-4000-8000-000000000007";

function createTwoAliceTabs(
  containerId: string,
  firstSessionId: string,
  secondSessionId: string,
) {
  return createRouterFixture([
    { containerIds: [containerId], sessionId: firstSessionId, userId: "alice" },
    {
      containerIds: [containerId],
      sessionId: secondSessionId,
      userId: "alice",
    },
  ]);
}

test("delivers a document event only to sockets interested in its containers", () => {
  const {
    router,
    sockets: [alice, bob],
  } = createRouterFixture([
    { containerIds: [C1, C2], userId: "alice" },
    { containerIds: [C2], userId: "bob" },
  ]);

  const event = documentEvent([C1]);
  router.routeServerEvent(event);

  // Only alice declared interest in c1.
  expect(alice.sent).toEqual([event]);
  expect(bob.sent).toEqual([]);
});

test("excludes the authoring session's own socket from its update echo", () => {
  // Two sessions of the same user, both interested in c1.
  const {
    router,
    sockets: [authorTab, otherTab],
  } = createTwoAliceTabs(C1, "alice-tab-a", "alice-tab-b");

  routeDocumentUpdateEvent(router, {
    containerIds: [C1],
    origin: { sessionId: "alice-tab-a", userId: "alice" },
  });

  // The authoring socket gets nothing back; its other tab still syncs.
  expect(authorTab.sent).toEqual([]);
  expect(otherTab.sent).toHaveLength(1);
});

test("strips origin from the payload forwarded to clients", () => {
  const {
    router,
    sockets: [reader],
  } = createRouterFixture([{ containerIds: [C1], userId: "bob" }]);

  routeDocumentUpdateEvent(router, {
    containerIds: [C1],
    origin: { sessionId: "alice-tab-a", userId: "alice" },
  });

  // The reader is not the author, so it receives the event — but the internal
  // origin (and its sensitive sessionId) is stripped before it goes out. The
  // router re-serializes the remaining fields in their original order, so the
  // forwarded payload is exactly the event minus `origin`.
  expect(reader.sent).toEqual([documentEvent([C1])]);
});

test("drops an event with a malformed origin to prevent session id leaks", () => {
  const {
    router,
    sockets: [reader],
  } = createRouterFixture([{ containerIds: [C1], userId: "bob" }]);

  // A partial origin (sessionId present, userId missing) is not a valid
  // identity. The published-event schema fails closed on it, so the event is
  // not delivered at all — and the sensitive sessionId in the payload can
  // never reach a client.
  routeDocumentUpdateEvent(router, {
    containerIds: [C1],
    origin: { sessionId: "sensitive-session-id" },
  });

  expect(reader.sent).toEqual([]);
});

test("delivers to every interested socket when no origin is tagged", () => {
  // An untagged event (e.g. attachment-bind, or pre-origin events) excludes
  // nobody — the author's own socket included — preserving prior behavior.
  const {
    router,
    sockets: [author],
  } = createRouterFixture([{ containerIds: [C1], userId: "alice" }]);

  const event = documentEvent([C1]);
  router.routeServerEvent(event);

  expect(author.sent).toEqual([event]);
});

test("delivers a shared-container event to every interested socket once", () => {
  const {
    router,
    sockets: [alice, bob],
  } = createRouterFixture([
    { containerIds: [SHARED], userId: "alice" },
    { containerIds: [SHARED], userId: "bob" },
  ]);

  // Two containers on the event, both mapping to the same socket -> one send.
  const event = documentEvent([SHARED, SHARED]);
  router.routeServerEvent(event);

  expect(alice.sent).toEqual([event]);
  expect(bob.sent).toEqual([event]);
});

test("routes container events by container, parent, and previous parent", () => {
  const {
    router,
    sockets: [parentWatcher],
  } = createRouterFixture([
    { containerIds: [PARENT], userId: "parent-watcher" },
  ]);

  routeContainerCreateEvent(router, { containerId: CHILD, parentId: PARENT });

  // The parent's watcher learns a child changed even without declaring the child.
  expect(parentWatcher.sent).toEqual([
    JSON.stringify({
      type: "container_children_changed",
      containerIds: [PARENT],
    }),
  ]);
});

test("delivers an origin-tagged container create to the author's other session, not the author", () => {
  // Both sessions of the same identity already know the parent (root) container.
  const {
    router,
    sockets: [authorTab, recoveredPeer],
  } = createTwoAliceTabs(PARENT, "alice-a", "alice-b");

  routeContainerCreateEvent(router, {
    containerId: CHILD,
    origin: { sessionId: "alice-a", userId: "alice" },
    parentId: PARENT,
  });

  // The authoring tab does not receive its own create echoed back...
  expect(authorTab.sent).toEqual([]);
  // ...but the same identity's other peer does (origin stripped), so it re-lists
  // the parent and surfaces the new folder — the cross-peer folder-sync path.
  expect(recoveredPeer.sent).toEqual([
    JSON.stringify({
      type: "container_children_changed",
      containerIds: [PARENT],
    }),
  ]);
});
