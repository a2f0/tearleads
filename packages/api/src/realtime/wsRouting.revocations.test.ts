import { expect, test } from "bun:test";
import {
  createRouterFixture,
  routeJsonEvent,
} from "../../test/helpers/realtime/wsRoutingFixtures";
import { C1, documentEvent } from "../../test/helpers/wsRouting";

const X = "00000000-0000-4000-8000-000000000008";
const Y = "00000000-0000-4000-8000-000000000009";

test("access_changed evicts interest and tells interested sockets to resync", () => {
  const {
    router,
    sockets: [alice, bob],
  } = createRouterFixture([
    { containerIds: [X, Y], userId: "alice" },
    { containerIds: [X], userId: "bob" },
  ]);

  routeJsonEvent(router, { type: "access_changed", containerId: X });

  const resync = JSON.stringify({ containerIds: [X], type: "resync_required" });
  // Y has an independent verified path and keeps its subscription.
  expect(alice.sent).toEqual([resync]);
  expect(bob.sent).toEqual([resync]);
  expect(router.interestedSocketCount(X)).toBe(0);
  expect(router.interestedSocketCount(Y)).toBe(1);

  router.routeServerEvent(documentEvent([X]));
  // No document delivery after eviction.
  expect(alice.sent).toEqual([resync]);
});

test("session_revoked closes only sockets for that session", () => {
  const {
    router,
    sockets: [aliceA, aliceB, bob],
  } = createRouterFixture([
    { containerIds: [C1], sessionId: "alice-a", userId: "alice" },
    { sessionId: "alice-b", userId: "alice" },
    { sessionId: "alice-a", userId: "bob" },
  ]);

  routeJsonEvent(router, {
    type: "session_revoked",
    userId: "alice",
    sessionId: "alice-a",
  });

  expect(aliceA.closed).toEqual([{ code: 1008, reason: "Session revoked" }]);
  expect(aliceB.closed).toEqual([]);
  expect(bob.closed).toEqual([]);
  expect(router.interestedSocketCount(C1)).toBe(0);

  router.routeServerEvent(documentEvent([C1]));
  expect(aliceA.sent).toEqual([]);
});
