import { expect, test } from "bun:test";
import { MAX_WS_CLIENT_MESSAGE_BYTES } from "@tearleads/validators/realtime";
import {
  asServerSocket,
  createFakeRealtimeBus,
  createOrganizationGatewayHarness,
  createTestSessionData,
  DEFAULT_ORG_CURSOR,
  DEFAULT_ORG_DECLARATION_ID,
  DEFAULT_ORGANIZATION_ID,
  DEFAULT_USER_ID,
  expectedAuthorizedOrgChangeFrames,
  flushAsyncRouting,
} from "../../test/helpers/realtime/gatewayFixtures";
import { fakeSocket } from "../../test/helpers/wsRouting";
import { createRealtimeGateway } from "./realtimeGateway";
import { createSessionRevocationNotifier } from "./sessionRevocation";

const CLEAR_DECLARATION_ID = "organization-interest-clear";

function startPendingOrganizationDeclaration() {
  const authorization = Promise.withResolvers<boolean>();
  const harness = createOrganizationGatewayHarness({
    authorizeOrganizationAccess: () => authorization.promise,
  });
  const { socket, ws } = harness.openSocket();
  const declaration = harness.declareOrganizations(ws, [
    DEFAULT_ORGANIZATION_ID,
  ]);
  return { authorization, declaration, harness, socket, ws };
}

test("caps websocket client message payloads at the router limit", () => {
  expect(createRealtimeGateway().websocket.maxPayloadLength).toBe(
    MAX_WS_CLIENT_MESSAGE_BYTES,
  );
});

test("rejects unauthorized organization declarations before indexing", async () => {
  const authorizationCalls: Array<{
    organizationId: string;
    userId: string;
  }> = [];
  const harness = createOrganizationGatewayHarness({
    authorizeOrganizationAccess: async (userId, organizationId) => {
      authorizationCalls.push({ organizationId, userId });
      return false;
    },
  });
  const { socket, ws } = harness.openSocket();

  await harness.declareOrganizations(ws, [DEFAULT_ORGANIZATION_ID]);
  await harness.publishOrganizationChange([DEFAULT_USER_ID]);
  await flushAsyncRouting();

  expect(authorizationCalls).toEqual([
    { organizationId: DEFAULT_ORGANIZATION_ID, userId: DEFAULT_USER_ID },
    { organizationId: DEFAULT_ORGANIZATION_ID, userId: DEFAULT_USER_ID },
  ]);
  expect(harness.sentFrames(socket)).toEqual([
    {
      type: "known_organizations_ack",
      declarationId: DEFAULT_ORG_DECLARATION_ID,
      organizationId: DEFAULT_ORGANIZATION_ID,
      authorized: false,
    },
  ]);
  harness.stop();
});

test("reauthorizes denied demand when a later audience restores access", async () => {
  let authorized = false;
  let authorizationCalls = 0;
  const harness = createOrganizationGatewayHarness({
    authorizeOrganizationAccess: async () => {
      authorizationCalls += 1;
      return authorized;
    },
  });
  const { socket, ws } = harness.openSocket();
  await harness.declareOrganizations(ws, [DEFAULT_ORGANIZATION_ID]);

  await harness.publishOrganizationChange([DEFAULT_USER_ID]);
  await flushAsyncRouting();
  expect(authorizationCalls).toBe(2);
  expect(socket.sent).toHaveLength(1);

  authorized = true;
  await harness.publishOrganizationChange([DEFAULT_USER_ID]);
  await flushAsyncRouting();

  expect(authorizationCalls).toBe(3);
  expect(harness.sentFrames(socket)).toEqual([
    {
      type: "known_organizations_ack",
      declarationId: DEFAULT_ORG_DECLARATION_ID,
      organizationId: DEFAULT_ORGANIZATION_ID,
      authorized: false,
    },
    {
      type: "organization_read_model_changed",
      organizationId: DEFAULT_ORGANIZATION_ID,
      cursor: DEFAULT_ORG_CURSOR,
    },
  ]);
  harness.stop();
});

test("does not index an organization until asynchronous authorization resolves", async () => {
  const { authorization, declaration, harness, socket } =
    startPendingOrganizationDeclaration();
  await harness.publishOrganizationChange([DEFAULT_USER_ID]);
  expect(socket.sent).toHaveLength(0);

  authorization.resolve(true);
  await declaration;
  await flushAsyncRouting();

  expect(harness.sentFrames(socket)).toEqual(
    expectedAuthorizedOrgChangeFrames(),
  );
  harness.stop();
});

test("a newer clear declaration defeats stale asynchronous authorization", async () => {
  const { authorization, declaration, harness, socket, ws } =
    startPendingOrganizationDeclaration();
  await harness.declareOrganizations(ws, [], CLEAR_DECLARATION_ID);
  authorization.resolve(true);
  await declaration;
  await harness.publishOrganizationChange([DEFAULT_USER_ID]);

  expect(harness.sentFrames(socket)).toEqual([
    {
      type: "known_organizations_ack",
      declarationId: CLEAR_DECLARATION_ID,
      organizationId: null,
      authorized: true,
    },
  ]);
  harness.stop();
});

test("cross-instance session revocation closes only the revoked session socket", async () => {
  const bus = createFakeRealtimeBus();
  const socketInstance = createRealtimeGateway({ subscribe: bus.subscribe });
  const logoutInstance = createRealtimeGateway({ subscribe: bus.subscribe });
  socketInstance.start();
  logoutInstance.start();

  const userId = "11111111-1111-4111-8111-111111111111";
  const revokedSessionId = "a".repeat(64);
  const otherSessionId = "b".repeat(64);
  const otherUserId = "22222222-2222-4222-8222-222222222222";
  const revoked = fakeSocket(userId, revokedSessionId);
  const sameUserOtherSession = fakeSocket(userId, otherSessionId);
  const otherUserSameSessionId = fakeSocket(otherUserId, revokedSessionId);

  socketInstance.websocket.open(asServerSocket(revoked));
  socketInstance.websocket.open(asServerSocket(sameUserOtherSession));
  socketInstance.websocket.open(asServerSocket(otherUserSameSessionId));

  const notifySessionRevoked = createSessionRevocationNotifier({
    publishEvent: bus.publish,
  });

  await notifySessionRevoked(createTestSessionData(userId, revokedSessionId));

  expect(revoked.closed).toEqual([{ code: 1008, reason: "Session revoked" }]);
  expect(sameUserOtherSession.closed).toEqual([]);
  expect(otherUserSameSessionId.closed).toEqual([]);

  socketInstance.stop();
  logoutInstance.stop();
});
