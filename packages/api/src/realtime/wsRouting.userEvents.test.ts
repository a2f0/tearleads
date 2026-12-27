import { expect, test } from "bun:test";
import {
  createRouterFixture,
  routeJsonEvent,
} from "../../test/helpers/realtime/wsRoutingFixtures";
import { scopeHintToInterest } from "./hintScoping";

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

const ROOT_ALICE = "00000000-0000-4000-8000-000000000010";
const FOLDER_F = "00000000-0000-4000-8000-000000000011";
const SIBLING_S = "00000000-0000-4000-8000-000000000012";

test("routes user_key_epoch_changed strictly to org co-members and direct-grant container watchers without leaking routing metadata", () => {
  const {
    router,
    sockets: [
      author,
      otherSession,
      coMemberOtherOrg,
      guestOwner,
      siblingWatcher,
      eve,
    ],
  } = createRouterFixture([
    { sessionId: "bob-a", userId: "bob" },
    { sessionId: "bob-b", userId: "bob" },
    { sessionId: "carol-a", userId: "carol" },
    // Alice watches the root of her org, which is an ancestor of shared folder F (Gap B).
    { containerIds: [ROOT_ALICE], sessionId: "alice-a", userId: "alice" },
    // Dave only watches sibling folder S under root-alice (not root-alice or F).
    { containerIds: [SIBLING_S], sessionId: "dave-a", userId: "dave" },
    { sessionId: "eve-a", userId: "eve" },
  ]);
  expect(router.interestOf(guestOwner)).toEqual([ROOT_ALICE]);
  expect(router.interestOf(siblingWatcher)).toEqual([SIBLING_S]);
  // Carol is actively watching an unrelated org, not Bob's org (Gap A).
  router.applyAuthorizedOrganizationInterest(
    coMemberOtherOrg,
    "00000000-0000-4000-8000-000000000099",
  );

  routeJsonEvent(router, {
    containerIds: [FOLDER_F],
    containerPaths: { [FOLDER_F]: [ROOT_ALICE, FOLDER_F] },
    keyEpoch: 2,
    origin: { sessionId: "bob-a", userId: "bob" },
    recipientUserIds: ["bob", "carol"],
    type: "user_key_epoch_changed",
    userId: "bob",
  });

  const expected = [
    JSON.stringify({
      keyEpoch: 2,
      type: "user_key_epoch_changed",
      userId: "bob",
    }),
  ];
  expect(author.sent).toEqual([]);
  expect(otherSession.sent).toEqual(expected);
  expect(coMemberOtherOrg.sent).toEqual(expected);
  expect(guestOwner.sent).toEqual(expected);
  // Security isolation: sibling watcher and unrelated Eve never receive the hint.
  expect(siblingWatcher.sent).toEqual([]);
  expect(eve.sent).toEqual([]);
});

test("fails closed when user_key_epoch_changed has an empty audience", () => {
  const {
    router,
    sockets: [alice],
  } = createRouterFixture([{ sessionId: "alice-a", userId: "alice" }]);

  routeJsonEvent(router, {
    containerIds: [],
    keyEpoch: 2,
    recipientUserIds: [],
    type: "user_key_epoch_changed",
    userId: "bob",
  });

  expect(alice.sent).toEqual([]);
  // Direct `scopeHintToInterest` check proves the scoping layer itself fails closed
  // independent of `recipientsForHint` indexing.
  expect(
    scopeHintToInterest(
      {
        containerIds: [FOLDER_F],
        containerPaths: { [FOLDER_F]: [ROOT_ALICE, FOLDER_F] },
        keyEpoch: 2,
        recipientUserIds: ["carol"],
        type: "user_key_epoch_changed",
        userId: "bob",
      },
      new Set([SIBLING_S]),
      "eve",
    ),
  ).toBeNull();
});
