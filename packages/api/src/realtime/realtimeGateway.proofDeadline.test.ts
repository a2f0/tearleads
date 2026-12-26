import { expect, test } from "bun:test";
import {
  createDeadlineClock,
  createDelayedReadableFixture,
  createToggleableDeadlineFixture,
  expectEvictedContainers,
  flushAsyncRouting,
  resyncFrames,
  withSentryErrorCapture,
} from "../../test/helpers/realtime/gatewayFixtures";
import {
  CONTAINER,
  OTHER,
} from "../../test/helpers/realtimeContainerAuthorization";

test("a reconnect discards an in-flight pass and verifies afresh", async () => {
  const { calls, f, release, setReadable } = createDelayedReadableFixture({
    blockOnCall: 2,
  });
  try {
    f.gateway.websocket.open(f.socket);
    await f.declare("known_containers", [CONTAINER, OTHER]);
    f.reconnect();
    await flushAsyncRouting();
    expect(calls()).toBe(2);
    // Revoked while that pass is still waiting; its invalidation is lost.
    setReadable([OTHER]);
    f.reconnect();
    await flushAsyncRouting();
    release.resolve();
    await flushAsyncRouting(2);
    // The pre-revocation result was discarded and a fresh verification ran.
    expect(calls()).toBe(3);
    expectEvictedContainers(f, [CONTAINER], [CONTAINER, OTHER], [OTHER]);
  } finally {
    release.resolve();
    f.gateway.stop();
  }
});

test("failing verifications evict at the proof deadline, not at the next tick", async () => {
  await withSentryErrorCapture(async () => {
    const ticks: number[] = [];
    const { clock, f, setFailing } = createToggleableDeadlineFixture({
      intervalMs: 10,
      maxProofAgeMs: 25,
      onAuthorize: (now) => {
        ticks.push(now);
      },
    });
    try {
      f.gateway.websocket.open(f.socket);
      await f.declare("known_containers", [CONTAINER, OTHER]);
      setFailing(true);
      await clock.advanceTo(24);
      expect(ticks).toEqual([0, 10, 20]);
      expect(f.router.interestedSocketCount(CONTAINER)).toBe(1);
      expect(resyncFrames(f.sent)).toEqual([]);
      // Ticks fall at 10, 20, 30; the deadline is 25 and wins.
      await clock.advanceTo(25);
      expect(f.router.interestedSocketCount(CONTAINER)).toBe(0);
      expect(f.router.interestedSocketCount(OTHER)).toBe(0);
      expect(resyncFrames(f.sent)).toEqual([
        { type: "resync_required", containerIds: [CONTAINER, OTHER] },
      ]);
      await clock.advanceTo(30);
      expect(resyncFrames(f.sent)).toHaveLength(1);
      expect(f.closed).toEqual([]);
    } finally {
      f.gateway.stop();
    }
  });
});

test("a successful verification re-arms the proof deadline from its own time", async () => {
  await withSentryErrorCapture(async () => {
    const { clock, f, setFailing } = createToggleableDeadlineFixture({
      intervalMs: 10,
      maxProofAgeMs: 30,
    });
    try {
      f.gateway.websocket.open(f.socket);
      await f.declare("known_containers", [CONTAINER, OTHER]);
      setFailing(true);
      await clock.advanceTo(25);
      setFailing(false);
      f.reconnect();
      await flushAsyncRouting();
      // Confirmed at 25: the deadline moves to 55 and the held resync goes out.
      expect(resyncFrames(f.sent)).toHaveLength(1);
      setFailing(true);
      await clock.advanceTo(30);
      expect(f.router.interestedSocketCount(CONTAINER)).toBe(1);
      await clock.advanceTo(54);
      expect(f.router.interestedSocketCount(CONTAINER)).toBe(1);
      expect(resyncFrames(f.sent)).toHaveLength(1);
      await clock.advanceTo(55);
      expect(f.router.interestedSocketCount(CONTAINER)).toBe(0);
      expect(resyncFrames(f.sent)).toHaveLength(2);
      expect(resyncFrames(f.sent).at(-1)).toEqual({
        type: "resync_required",
        containerIds: [CONTAINER, OTHER],
      });
      expect(f.closed).toEqual([]);
    } finally {
      f.gateway.stop();
    }
  });
});

test("stopping the gateway disarms every proof deadline", async () => {
  const { clock, f, setFailing } = createToggleableDeadlineFixture({
    intervalMs: 10,
    maxProofAgeMs: 25,
  });
  f.gateway.websocket.open(f.socket);
  await f.declare("known_containers", [CONTAINER, OTHER]);
  setFailing(true);
  const framesBeforeStop = f.sent.length;
  f.gateway.stop();
  expect(clock.pending()).toBe(0);
  await clock.advanceTo(60);
  // Nothing fires from a stopped gateway: no eviction, no frame.
  expect(f.sent).toHaveLength(framesBeforeStop);
  expect(f.router.interestedSocketCount(CONTAINER)).toBe(1);
});

test("a declaration straddling the proof deadline re-authorizes instead of installing", async () => {
  const clock = createDeadlineClock();
  const { calls, f, release, setReadable } = createDelayedReadableFixture({
    blockOnCall: 2,
    revalidation: {
      intervalMs: 0,
      maxProofAgeMs: 30,
      now: clock.now,
      schedule: clock.schedule,
    },
  });
  try {
    f.gateway.websocket.open(f.socket);
    await f.declare("known_containers", [CONTAINER]);
    const adding = f.declare("known_containers.add", [OTHER]);
    await flushAsyncRouting();
    expect(calls()).toBe(2);
    // The deadline passes while the declaration's query is open; the held
    // subscription is evicted and, meanwhile, the pending grant is revoked
    // with its invalidation lost.
    await clock.advanceTo(30);
    expect(f.router.interestedSocketCount(CONTAINER)).toBe(0);
    expect(resyncFrames(f.sent)).toEqual([
      { type: "resync_required", containerIds: [CONTAINER] },
    ]);
    setReadable([]);
    release.resolve();
    await adding;
    // The pre-eviction answer was discarded; fresh authorization refused it.
    expect(calls()).toBe(3);
    expect(f.router.interestedSocketCount(OTHER)).toBe(0);
    expect(f.sent.at(-1)).toEqual({
      type: "known_containers_ack",
      containerIds: [],
      declarationId: "declaration",
    });
    // The client's re-declaration authorizes normally.
    setReadable([CONTAINER, OTHER]);
    await f.declare("known_containers.add", [CONTAINER]);
    expect(calls()).toBe(4);
    expect(f.router.interestedSocketCount(CONTAINER)).toBe(1);
    expect(f.closed).toEqual([]);
  } finally {
    release.resolve();
    f.gateway.stop();
  }
});
