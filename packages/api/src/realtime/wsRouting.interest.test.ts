import { expect, test } from "bun:test";
import {
  createRouterFixture,
  declareKnownContainers,
} from "../../test/helpers/realtime/wsRoutingFixtures";
import {
  applyContainerInterest,
  C1,
  C2,
  documentEvent,
} from "../../test/helpers/wsRouting";

test("applies interest add/remove deltas", () => {
  const {
    router,
    sockets: [alice],
  } = createRouterFixture([{ userId: "alice" }]);

  declareKnownContainers(router, alice, [C1], "known_containers.add");
  router.routeServerEvent(documentEvent([C1]));
  expect(alice.sent).toHaveLength(1);

  declareKnownContainers(router, alice, [C1], "known_containers.remove");
  router.routeServerEvent(documentEvent([C1]));
  // No new delivery after the container was dropped from interest.
  expect(alice.sent).toHaveLength(1);
  expect(router.interestedSocketCount(C1)).toBe(0);
});

test("drops a closed socket from all routing", () => {
  const {
    router,
    sockets: [alice],
  } = createRouterFixture([{ containerIds: [C1], userId: "alice" }]);

  router.close(alice);
  router.routeServerEvent(documentEvent([C1]));

  expect(alice.sent).toEqual([]);
  expect(router.interestedSocketCount(C1)).toBe(0);
});

test("reports the applied interest change back to the caller", () => {
  const {
    router,
    sockets: [alice],
  } = createRouterFixture([{ userId: "alice" }]);

  expect(declareKnownContainers(router, alice, [C1])).toEqual({
    kind: "replace",
    containerIds: [C1],
  });
  expect(
    declareKnownContainers(router, alice, [C2], "known_containers.add"),
  ).toEqual({ kind: "add", containerIds: [C2] });
  expect(
    declareKnownContainers(router, alice, [C1], "known_containers.remove"),
  ).toEqual({ kind: "remove", containerIds: [C1] });
  expect(applyContainerInterest(router, alice, "not json")).toBeNull();
  expect(
    applyContainerInterest(router, alice, JSON.stringify({ type: "other" })),
  ).toBeNull();
});

test("ignores malformed client messages and unscoped events", () => {
  const {
    router,
    sockets: [alice],
  } = createRouterFixture([{ userId: "alice" }]);
  applyContainerInterest(router, alice, "not json");
  applyContainerInterest(router, alice, JSON.stringify({ type: "unknown" }));
  router.routeServerEvent("not json");
  router.routeServerEvent(JSON.stringify({ type: "mystery" }));

  expect(alice.sent).toEqual([]);
});

test("rejects malformed and oversized client interest declarations", () => {
  const {
    router,
    sockets: [alice],
  } = createRouterFixture([{ userId: "alice" }]);

  expect(
    declareKnownContainers(router, alice, [C1, "not-a-container-id"]),
  ).toBeNull();
  expect(router.interestedSocketCount(C1)).toBe(0);

  const repeatedId = "00000000-0000-4000-8000-000000000010";
  expect(
    declareKnownContainers(
      router,
      alice,
      Array.from({ length: 10_001 }, () => repeatedId),
    ),
  ).toBeNull();
  expect(router.interestedSocketCount(repeatedId)).toBe(0);
});
