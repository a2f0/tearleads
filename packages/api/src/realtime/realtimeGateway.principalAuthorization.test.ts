import { expect, test } from "bun:test";
import {
  createGatedAuthorizationFixture,
  resyncFrames,
} from "../../test/helpers/realtime/gatewayFixtures";
import {
  CONTAINER,
  fixture,
  OTHER,
} from "../../test/helpers/realtimeContainerAuthorization";

const principal = { principalType: "group", principalId: "readers" };
const principalKeys = ["principal:group:readers"];

test("membership changes evict subscriptions that depend on that principal", async () => {
  const f = fixture({ principalKeys, authorize: async (_user, ids) => ids });
  f.gateway.websocket.open(f.socket);
  await f.declare();
  f.publish({
    type: "principal_access_changed",
    ...principal,
    principalId: "unrelated",
  });
  expect(f.router.interestedSocketCount(CONTAINER)).toBe(1);
  f.publish({ type: "principal_access_changed", ...principal });
  expect(f.router.interestedSocketCount(CONTAINER)).toBe(0);
  expect(f.sent.at(-1)).toEqual({
    type: "resync_required",
    containerIds: [CONTAINER],
  });
  f.gateway.stop();
});

test("membership changes invalidate a pending authorization before installation", async () => {
  const { authorization, calls, f, started } = createGatedAuthorizationFixture({
    onSubsequentCall: async () => [],
    principalKeys,
  });
  f.gateway.websocket.open(f.socket);
  const pending = f.declare();
  await started.promise;
  f.publish({ type: "principal_access_changed", ...principal });
  authorization.resolve([CONTAINER]);
  await pending;
  expect(calls()).toBe(2);
  expect(f.router.interestedSocketCount(CONTAINER)).toBe(0);
  expect(f.closed).toEqual([]);
  f.gateway.stop();
});

test("one principal change batches all affected interests into one frame per socket", async () => {
  const f = fixture({ principalKeys, authorize: async (_user, ids) => ids });
  f.gateway.websocket.open(f.socket);
  await f.declare("known_containers", [CONTAINER, OTHER]);
  f.publish({ type: "principal_access_changed", ...principal });
  expect(resyncFrames(f.sent)).toEqual([
    { type: "resync_required", containerIds: [CONTAINER, OTHER] },
  ]);
  expect(f.router.interestedSocketCount(CONTAINER)).toBe(0);
  expect(f.router.interestedSocketCount(OTHER)).toBe(0);
  f.gateway.stop();
});
