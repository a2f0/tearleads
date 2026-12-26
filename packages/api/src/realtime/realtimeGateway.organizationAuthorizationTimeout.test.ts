import { expect, test } from "bun:test";
import {
  createOrganizationGatewayHarness,
  DEFAULT_ORG_CURSOR,
  DEFAULT_ORG_DECLARATION_ID,
  DEFAULT_ORGANIZATION_ID,
  DEFAULT_USER_ID,
  expectedAuthorizedOrgChangeFrames,
  flushAsyncRouting,
} from "../../test/helpers/realtime/gatewayFixtures";
import type { FakeSocket } from "../../test/helpers/wsRouting";
import { WsEventRouter } from "./wsRouting";

const SECOND_USER_ID = "20000000-0000-4000-8000-00000000000a";

async function settleWithin<T>(promise: Promise<T>, timeoutMs = 500) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("Timed out waiting for asynchronous routing.")),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

async function waitForSentMessageCount(
  socket: FakeSocket,
  expectedCount: number,
): Promise<void> {
  await settleWithin(
    (async () => {
      while (socket.sent.length < expectedCount) {
        await flushAsyncRouting();
      }
    })(),
  );
}

test("authorization timeout acknowledges denial and leaves late success inert", async () => {
  const authorization = Promise.withResolvers<boolean>();
  const router = new WsEventRouter();
  const harness = createOrganizationGatewayHarness({
    authorizeOrganizationAccess: () => authorization.promise,
    organizationAuthorizationTimeoutMs: 5,
    router,
    start: false,
  });
  const { socket, ws } = harness.openSocket();

  await settleWithin(
    harness.declareOrganizations(ws, [DEFAULT_ORGANIZATION_ID]),
  );
  expect(harness.sentFrames(socket)).toEqual([
    {
      type: "known_organizations_ack",
      declarationId: DEFAULT_ORG_DECLARATION_ID,
      organizationId: DEFAULT_ORGANIZATION_ID,
      authorized: false,
    },
  ]);

  authorization.resolve(true);
  await flushAsyncRouting();
  router.routeServerEvent(
    JSON.stringify({
      type: "organization_read_model_changed",
      organizationId: DEFAULT_ORGANIZATION_ID,
      cursor: DEFAULT_ORG_CURSOR,
      recipientUserIds: [DEFAULT_USER_ID],
    }),
  );
  expect(socket.sent).toHaveLength(1);
  harness.stop();
});

test("a stalled declaration cannot strand events for authorized recipients", async () => {
  const neverAuthorized = new Promise<boolean>(() => undefined);
  const harness = createOrganizationGatewayHarness({
    authorizeOrganizationAccess: (userId) =>
      userId === DEFAULT_USER_ID ? Promise.resolve(true) : neverAuthorized,
    organizationAuthorizationTimeoutMs: 5,
  });
  const authorized = harness.openSocket(DEFAULT_USER_ID, "session-a");
  const stalled = harness.openSocket(SECOND_USER_ID, "session-b");
  await harness.declareOrganizations(authorized.ws, [DEFAULT_ORGANIZATION_ID]);
  const stalledDeclaration = harness.declareOrganizations(
    stalled.ws,
    [DEFAULT_ORGANIZATION_ID],
    "organization-interest-b",
  );

  await harness.publishOrganizationChange([DEFAULT_USER_ID, SECOND_USER_ID]);
  await settleWithin(stalledDeclaration);
  await waitForSentMessageCount(authorized.socket, 2);

  expect(harness.sentFrames(authorized.socket)).toEqual(
    expectedAuthorizedOrgChangeFrames(),
  );
  expect(harness.sentFrames(stalled.socket)).toEqual([
    {
      type: "known_organizations_ack",
      declarationId: "organization-interest-b",
      organizationId: DEFAULT_ORGANIZATION_ID,
      authorized: false,
    },
  ]);
  harness.stop();
});
