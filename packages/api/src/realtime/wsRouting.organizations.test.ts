import { expect, test } from "bun:test";
import {
  createRouterFixture,
  declareAuthorizedOrganization,
  parsedSentFrames,
  routeJsonEvent,
} from "../../test/helpers/realtime/wsRoutingFixtures";

const ORG_A = "00000000-0000-4000-8000-00000000000a";
const ORG_B = "00000000-0000-4000-8000-00000000000b";
const USER_A = "10000000-0000-4000-8000-00000000000a";
const USER_B = "20000000-0000-4000-8000-00000000000b";
const DECLARATION_ID = "organization-interest-a";
const CURSOR = "eyJ2ZXJzaW9uIjo2fQ";

test("routes the committed cursor to the audience including the author session", () => {
  const {
    router,
    sockets: [author, sameSessionPeer, otherSession, otherOrganization],
  } = createRouterFixture([
    { sessionId: "shared-session", userId: USER_A },
    { sessionId: "shared-session", userId: USER_A },
    { sessionId: "other-session", userId: USER_A },
    { userId: USER_B },
  ]);
  declareAuthorizedOrganization(router, author, ORG_A, DECLARATION_ID);
  declareAuthorizedOrganization(router, sameSessionPeer, ORG_A, DECLARATION_ID);
  declareAuthorizedOrganization(router, otherSession, ORG_A, DECLARATION_ID);
  declareAuthorizedOrganization(
    router,
    otherOrganization,
    ORG_B,
    DECLARATION_ID,
  );

  routeJsonEvent(router, {
    type: "organization_read_model_changed",
    organizationId: ORG_A,
    cursor: CURSOR,
    recipientUserIds: [USER_A],
    internalOnly: "must not cross the websocket boundary",
  });

  const clientMessage = {
    type: "organization_read_model_changed",
    organizationId: ORG_A,
    cursor: CURSOR,
  };
  for (const socket of [author, sameSessionPeer, otherSession]) {
    expect(parsedSentFrames(socket)).toEqual([clientMessage]);
  }
  expect(otherOrganization.sent).toEqual([]);
});

test("organization interest replaces scope and is removed on close", () => {
  const {
    router,
    sockets: [alice],
  } = createRouterFixture([{ userId: USER_A }]);
  declareAuthorizedOrganization(router, alice, ORG_A, DECLARATION_ID);
  declareAuthorizedOrganization(router, alice, ORG_B, DECLARATION_ID);

  routeJsonEvent(router, {
    type: "organization_read_model_changed",
    organizationId: ORG_A,
    cursor: CURSOR,
    recipientUserIds: [USER_A],
  });
  expect(alice.sent).toEqual([]);

  routeJsonEvent(router, {
    type: "organization_read_model_changed",
    organizationId: ORG_B,
    cursor: CURSOR,
    recipientUserIds: [USER_A],
  });
  expect(alice.sent).toHaveLength(1);

  router.close(alice);
  routeJsonEvent(router, {
    type: "organization_read_model_changed",
    organizationId: ORG_B,
    cursor: CURSOR,
    recipientUserIds: [USER_A],
  });
  expect(alice.sent).toHaveLength(1);
});

test("rejects malformed organization interest declarations", () => {
  const {
    router,
    sockets: [alice],
  } = createRouterFixture([{ userId: USER_A }]);

  expect(
    router.handleClientMessage(
      alice,
      JSON.stringify({
        type: "known_organizations",
        declarationId: DECLARATION_ID,
        organizationIds: [ORG_A, ORG_B],
      }),
    ),
  ).toBeNull();
  expect(
    router.handleClientMessage(
      alice,
      JSON.stringify({
        type: "known_organizations",
        declarationId: DECLARATION_ID,
        organizationIds: ["not-an-organization-id"],
      }),
    ),
  ).toBeNull();
  for (const declarationId of [undefined, "", 42, "x".repeat(129)]) {
    expect(
      router.handleClientMessage(
        alice,
        JSON.stringify({
          type: "known_organizations",
          declarationId,
          organizationIds: [ORG_A],
        }),
      ),
    ).toBeNull();
  }

  routeJsonEvent(router, {
    type: "organization_read_model_changed",
    organizationId: ORG_A,
    cursor: CURSOR,
    recipientUserIds: [USER_A],
  });
  expect(alice.sent).toEqual([]);
});

test("accepts an organization declaration ID at the maximum length", () => {
  const {
    router,
    sockets: [alice],
  } = createRouterFixture([{ userId: USER_A }]);
  const declarationId = "x".repeat(128);

  expect(
    router.handleClientMessage(
      alice,
      JSON.stringify({
        type: "known_organizations",
        declarationId,
        organizationIds: [ORG_A],
      }),
    ),
  ).toEqual({
    declarationId,
    kind: "organization-replace",
    organizationId: ORG_A,
  });
});

test("drops organization events without a strict authoritative audience", () => {
  const {
    router,
    sockets: [alice],
  } = createRouterFixture([{ userId: USER_A }]);
  declareAuthorizedOrganization(router, alice, ORG_A, DECLARATION_ID);

  for (const event of [
    { type: "organization_read_model_changed", organizationId: ORG_A },
    {
      type: "organization_read_model_changed",
      organizationId: ORG_A,
      cursor: CURSOR,
      recipientUserIds: [USER_A, "not-a-user-id"],
    },
    {
      type: "organization_read_model_changed",
      organizationId: ORG_A,
      recipientUserIds: [USER_A],
    },
  ]) {
    routeJsonEvent(router, event);
  }

  expect(alice.sent).toEqual([]);
});

test("notifies an audience revocation once and restores later delivery", () => {
  const {
    router,
    sockets: [alice, bob],
  } = createRouterFixture([{ userId: USER_A }, { userId: USER_B }]);
  declareAuthorizedOrganization(router, alice, ORG_A, DECLARATION_ID);
  declareAuthorizedOrganization(router, bob, ORG_A, DECLARATION_ID);

  const publishTo = (recipientUserIds: string[]) =>
    routeJsonEvent(router, {
      type: "organization_read_model_changed",
      organizationId: ORG_A,
      cursor: CURSOR,
      recipientUserIds,
    });

  const cycleFrames = [
    {
      type: "organization_read_model_changed",
      organizationId: ORG_A,
      cursor: CURSOR,
    },
    {
      type: "organization_read_model_access_revoked",
      organizationId: ORG_A,
    },
  ];

  publishTo([USER_A, USER_B]);
  publishTo([USER_B]);
  publishTo([USER_B]);
  expect(parsedSentFrames(alice)).toEqual(cycleFrames);
  expect(bob.sent).toHaveLength(3);

  publishTo([USER_A, USER_B]);
  publishTo([USER_B]);
  expect(parsedSentFrames(alice)).toEqual([...cycleFrames, ...cycleFrames]);
});
