import { expect, test } from "bun:test";
import {
  createRouterFixture,
  routeJsonEvent,
} from "../../test/helpers/realtime/wsRoutingFixtures";

const USER_EVENT_SOCKETS = [
  { sessionId: "alice-a", userId: "alice" },
  { sessionId: "alice-b", userId: "alice" },
  { userId: "bob" },
] as const;

test("routes scopeless user events to that user's sockets only", () => {
  const {
    router,
    sockets: [aliceA, aliceB, bob],
  } = createRouterFixture(USER_EVENT_SOCKETS);

  const event = JSON.stringify({
    type: "user_registered",
    userId: "alice",
    fingerprint: "fp",
  });
  router.routeServerEvent(event);

  expect(aliceA.sent).toEqual([event]);
  expect(aliceB.sent).toEqual([event]);
  expect(bob.sent).toEqual([]);
});

test("routes a user-scoped discovery hint to the author's other session", () => {
  const {
    router,
    sockets: [author, otherSession, bob],
  } = createRouterFixture(USER_EVENT_SOCKETS);

  routeJsonEvent(router, {
    type: "shared_with_you",
    userId: "alice",
    origin: { sessionId: "alice-a", userId: "alice" },
  });

  expect(author.sent).toEqual([]);
  expect(otherSession.sent).toEqual([
    JSON.stringify({ type: "shared_with_you", userId: "alice" }),
  ]);
  expect(bob.sent).toEqual([]);
});
