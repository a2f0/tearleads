import { expect, test } from "bun:test";
import {
  createDelayedReadableFixture,
  expectEvictedContainers,
  flushAsyncRouting,
  resyncFrames,
  withSentryErrorCapture,
} from "../../test/helpers/realtime/gatewayFixtures";
import {
  CONTAINER,
  fixture,
  OTHER,
  recordingSocket,
} from "../../test/helpers/realtimeContainerAuthorization";

test("a pre-outage query that answers after reconnect is not installed", async () => {
  await withSentryErrorCapture(async () => {
    const { calls, f, release, setReadable } = createDelayedReadableFixture({
      blockOnCall: 2,
      timeoutMs: 20,
    });
    try {
      f.gateway.websocket.open(f.socket);
      await f.declare("known_containers", [CONTAINER, OTHER]);
      f.reconnect();
      await flushAsyncRouting();
      expect(calls()).toBe(2);
      // The pass times out; the raw query keeps its slot until it settles.
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(f.router.interestedSocketCount(CONTAINER)).toBe(1);
      // Revoked during the outage; the invalidation is gone for good.
      setReadable([OTHER]);
      f.reconnect();
      await flushAsyncRouting();
      expect(calls()).toBe(2);
      release.resolve();
      await flushAsyncRouting(4);
      // The stale answer was awaited, not shared: a fresh query refused the id.
      expect(calls()).toBe(3);
      expectEvictedContainers(f, [CONTAINER], [CONTAINER, OTHER], [OTHER]);
    } finally {
      release.resolve();
      f.gateway.stop();
    }
  });
});

test("a declaration awaiting a pre-outage query discards its answer after reconnect", async () => {
  const { calls, f, release, setReadable } = createDelayedReadableFixture({
    blockOnCall: 1,
  });
  try {
    f.gateway.websocket.open(f.socket);
    const declaration = f.declare("known_containers", [CONTAINER, OTHER]);
    await flushAsyncRouting();
    expect(calls()).toBe(1);
    // Revoked while the declaration's query is still open; the invalidation
    // is lost and the subscriber reconnects.
    setReadable([OTHER]);
    f.reconnect();
    await flushAsyncRouting();
    release.resolve();
    await declaration;
    // The pre-revocation grant was discarded and a fresh query refused the id.
    const ack = f.sent.find(
      (frame) => Reflect.get(frame, "type") === "known_containers_ack",
    );
    expect(ack).toEqual({
      type: "known_containers_ack",
      containerIds: [OTHER],
      declarationId: "declaration",
    });
    expect(calls()).toBeGreaterThanOrEqual(2);
    expect(f.router.interestedSocketCount(CONTAINER)).toBe(0);
    expect(f.router.interestedSocketCount(OTHER)).toBe(1);
    expect(f.closed).toEqual([]);
  } finally {
    release.resolve();
    f.gateway.stop();
  }
});

test("the first subscription catches up sockets opened before it, not ones opened after", async () => {
  const f = fixture({ authorize: async (_user, ids) => ids });
  const early = recordingSocket("early", "session-early");
  f.gateway.websocket.open(f.socket);
  f.gateway.websocket.open(early.socket);
  await f.declare("known_containers", [CONTAINER]);
  await f.declare("known_containers", [OTHER], early.socket);
  // The subscriber's first subscription holds only now; everything published
  // before it is gone, so both open sockets resync.
  f.reconnect();
  await flushAsyncRouting();
  expect(resyncFrames(f.sent)).toEqual([
    { type: "resync_required", containerIds: [CONTAINER] },
  ]);
  expect(resyncFrames(early.sent)).toEqual([
    { type: "resync_required", containerIds: [OTHER] },
  ]);

  const late = recordingSocket("late", "session-late");
  f.gateway.websocket.open(late.socket);
  await f.declare("known_containers", [OTHER], late.socket);
  await flushAsyncRouting();
  expect(
    late.sent.filter(
      (frame) =>
        Reflect.get(frame, "type") === "resync_required" ||
        Reflect.get(frame, "type") === "shared_with_you",
    ),
  ).toEqual([]);
  f.gateway.stop();
});
