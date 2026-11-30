import { expect, test } from "bun:test";
import {
  createRequestTimeline,
  peakInFlight,
  quiet,
  type RequestInterval,
  routeWaits,
  serialRequests,
  startedWithin,
  TimelineRequestMetrics,
  waitingMs,
} from "./requestTimeline";

const SYNC = "POST /documents/{documentId}/sync";
const PROJECTION = "GET /containers/{containerId}/writer-projection";

function interval(
  startedAt: number,
  endedAt: number,
  route = SYNC,
): RequestInterval {
  return { route, startedAt, endedAt };
}

test("a timeline records each request once, when it finishes", () => {
  let clock = 0;
  const timeline = createRequestTimeline(() => clock);
  const first = timeline.begin(PROJECTION);
  clock = 5;
  const second = timeline.begin(SYNC);
  expect(timeline.inFlight()).toBe(2);
  expect(timeline.started()).toBe(2);
  clock = 8;
  second("failed");
  second("succeeded");
  clock = 12;
  first("succeeded");
  expect(timeline.inFlight()).toBe(0);
  expect(timeline.failed()).toBe(1);
  expect(timeline.intervals()).toEqual([
    interval(5, 8, SYNC),
    interval(0, 12, PROJECTION),
  ]);
});

test("requests sent one after another form a chain as long as their count", () => {
  const serial = [interval(0, 10), interval(10, 20), interval(21, 30)];
  expect(serialRequests(serial)).toBe(3);
  expect(peakInFlight(serial)).toBe(1);
});

test("requests sent four at a time form a chain a quarter as long", () => {
  // Two waves of four, as a prefetch with four workers sends them.
  const waves = [0, 10].flatMap((start) =>
    [0, 1, 2, 3].map((worker) => interval(start + worker, start + 9)),
  );
  expect(serialRequests(waves)).toBe(2);
  expect(peakInFlight(waves)).toBe(4);
});

test("a long request does not hide the short ones it overlaps", () => {
  const mixed = [interval(0, 100), interval(1, 2), interval(3, 4)];
  expect(serialRequests(mixed)).toBe(2);
  expect(peakInFlight(mixed)).toBe(2);
  expect(serialRequests([])).toBe(0);
  expect(peakInFlight([])).toBe(0);
});

test("routes are counted, and a window keeps the requests it started", () => {
  const all = [
    interval(0, 4, PROJECTION),
    interval(5, 9, SYNC),
    interval(9, 30, SYNC),
  ];
  expect(routeWaits(all)).toEqual([
    { route: SYNC, count: 2, peakInFlight: 1, waitingMs: 25 },
    { route: PROJECTION, count: 1, peakInFlight: 1, waitingMs: 4 },
  ]);
  expect(startedWithin(all, 5, 9)).toEqual([interval(5, 9, SYNC)]);
});

test("time waiting on requests counts overlapping requests once", () => {
  // Two together, a gap, then one that contains another.
  const requests = [
    interval(0, 10),
    interval(4, 12),
    interval(20, 50),
    interval(25, 30),
  ];
  expect(waitingMs(requests)).toBe(42);
  expect(waitingMs([])).toBe(0);
});

test("a route sent in series waits a round trip for each request", () => {
  // Four folder proofs sent together, then four syncs one after another.
  const pull = [
    ...[0, 1, 2, 3].map((worker) => interval(worker, 10, PROJECTION)),
    ...[10, 20, 30, 40].map((start) => interval(start, start + 10, SYNC)),
  ];
  expect(routeWaits(pull)).toEqual([
    { route: PROJECTION, count: 4, peakInFlight: 4, waitingMs: 10 },
    { route: SYNC, count: 4, peakInFlight: 1, waitingMs: 40 },
  ]);
});

test("the SDK's metrics record each request on the timeline and keep counting", () => {
  const metrics = new TimelineRequestMetrics();
  // Only the method and path template are read from an operation here.
  const operation = {
    id: "syncDocument",
    method: "POST",
    path: "/documents/{documentId}/sync",
  } as unknown as Parameters<TimelineRequestMetrics["begin"]>[1];

  const finish = metrics.begin("alice", operation);
  expect(metrics.timeline.inFlight()).toBe(1);
  expect(metrics.getSnapshot("alice").inFlight).toBe(1);

  finish("succeeded", { totalMs: 12, databaseMs: 7 });
  expect(metrics.timeline.inFlight()).toBe(0);
  expect(metrics.timeline.intervals().map(({ route }) => route)).toEqual([
    SYNC,
  ]);
  // The SDK's own counts and server timings still reach the base class.
  const [endpoint] = metrics.getSnapshot("alice").endpoints;
  expect(endpoint?.succeeded).toBe(1);
  expect(endpoint?.inFlight).toBe(0);
  expect(endpoint?.serverDuration).not.toBeNull();
  expect(endpoint?.databaseDuration).not.toBeNull();

  metrics.begin("alice", operation)("failed");
  expect(metrics.timeline.failed()).toBe(1);
  expect(metrics.getSnapshot("alice").failed).toBe(1);
});

/** A clock that advances only when the code under test sleeps. */
function fakeClock(onSleep: (now: number) => void = () => undefined) {
  let now = 0;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
      onSleep(now);
    },
  };
}

test("quiet waits out a request in flight and a full window after the last start", async () => {
  const timeline = createRequestTimeline();
  const finish = timeline.begin(SYNC);
  const clock = fakeClock((now) => {
    // The first request lands at 100 ms; a timer sends another at 300 ms.
    if (now === 100) finish("succeeded");
    if (now === 300) timeline.begin(SYNC)("succeeded");
  });
  await quiet(timeline, 500, 10_000, clock);
  // Quiet since the request at 300 ms, not since the one that landed at 100.
  expect(clock.now()).toBe(800);
});

test("quiet gives up when requests never stop", async () => {
  const timeline = createRequestTimeline();
  const clock = fakeClock(() => timeline.begin(SYNC)("succeeded"));
  await expect(quiet(timeline, 500, 2_000, clock)).rejects.toThrow(
    "The requests did not go quiet.",
  );
});
