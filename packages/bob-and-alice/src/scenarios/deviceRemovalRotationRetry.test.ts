import { afterEach, expect, test } from "bun:test";
import { expectNoSecurityIncidents } from "../harness/expectations";
import {
  loadBuiltinGroupIds,
  readMemberKeyEpoch,
} from "../harness/groupKeyEpochs";
import { until } from "../harness/until";
import { World } from "../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

test("the install that removed a device finishes the rotation after a restart", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const laptop = await world.restartDevice(alice);
  const phone = await world.restartDevice(alice, await world.newDevice(alice));
  const phoneId = (await phone.sdk.session.listSessions()).find(
    (session) => session.isCurrent,
  )?.deviceId;
  if (!phoneId) throw new Error("expected the phone's device");
  const groupIds = await loadBuiltinGroupIds(laptop);

  // The removal is committed, and then the server fails every request that the
  // rotation of Alice's own groups needs.
  let outage = true;
  laptop.transport.overrideResponses(
    (request) =>
      outage &&
      (request.method === "POST" || request.path.includes("/principals/")),
    () => new Response("unavailable", { status: 503 }),
  );
  expect(await laptop.sdk.devices.remove(phoneId)).toEqual({
    personalOrgRotated: false,
    status: "removed",
    thisInstall: false,
  });
  for (const groupId of groupIds)
    expect(await readMemberKeyEpoch(laptop, groupId, alice.userId)).toBe(1);

  outage = false;
  const restarted = await world.restartDevice(alice, laptop);
  await until(async () => {
    for (const groupId of groupIds) {
      const epoch = await readMemberKeyEpoch(restarted, groupId, alice.userId);
      if (epoch !== 2) return false;
    }
    return true;
  }, "the restarted laptop to rotate Admins and Members to the new key");
  await restarted.idle();

  // Later starts look once, and a look that finds nothing costs two reads:
  // docs/sync/request-budgets.md#checks-for-stale-keys.
  const history = restarted.transport.history;
  const before = history.length;
  const settled = await world.restartDevice(alice, restarted);
  const looks = () =>
    history
      .slice(before)
      .map(({ method, path }) => `${method} ${path}`)
      .filter((request) =>
        /\/(principals|auth\/device-states)\//.test(request),
      );
  await until(
    () => looks().some((request) => request.includes("/principals/")),
    "the next start to look for stale groups",
  );
  await settled.idle();
  const organizationId =
    settled.sdk.runtime.input().auth.defaultOrganizationId ?? "";
  expect(looks()).toEqual([
    expect.stringMatching(
      new RegExp(`^GET /auth/device-states/${alice.userId}`),
    ),
    expect.stringMatching(
      new RegExp(`^GET /principals/organization/${organizationId}/policy`),
    ),
  ]);
  expectNoSecurityIncidents(world);
}, 180_000);
