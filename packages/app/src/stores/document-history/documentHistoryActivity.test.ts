import { expect, test } from "bun:test";
import type { DocumentEditAttributionResponse } from "@tearleads/validators/response";
import { buildDocumentHistoryActivity } from "./documentHistoryActivity";

type Segment = DocumentEditAttributionResponse["segments"][number];

function segment(overrides: Partial<Segment>): Segment {
  return {
    authorityKind: "direct",
    endCounter: 10,
    peerId: "1",
    startCounter: 0,
    writerKeyFingerprint: "fp-ada",
    writerUserId: "ada",
    ...overrides,
  };
}

function stop(peerId: string, startCounter: number, endCounter: number) {
  return { endCounter, peerId, startCounter };
}

test("empty history yields no lanes", () => {
  expect(buildDocumentHistoryActivity([], [])).toEqual({
    binCount: 0,
    laneIndexByStop: [],
    lanes: [],
  });
});

test("offline or unattributed history renders a single activity lane", () => {
  const activity = buildDocumentHistoryActivity(
    [stop("1", 0, 2), stop("1", 2, 22), stop("2", 0, 5)],
    [],
  );

  expect(activity.binCount).toBe(3);
  expect(activity.lanes).toHaveLength(1);
  expect(activity.lanes[0]?.kind).toBe("activity");
  expect(activity.lanes[0]?.totalOps).toBe(27);
  expect(activity.lanes[0]?.runs).toHaveLength(1);
  expect(activity.lanes[0]?.runs[0]?.startBin).toBe(0);
  expect(activity.lanes[0]?.runs[0]?.endBin).toBe(2);
  // The largest edit (20 ops) reaches peak intensity while smaller edits stay visible.
  const intensities = activity.lanes[0]?.runs[0]?.intensities ?? [];
  expect(intensities).toHaveLength(3);
  expect(intensities[1]).toBe(1);
  expect(intensities[0]).toBeGreaterThanOrEqual(0.28);
  expect(intensities[0]).toBeLessThan(intensities[2] ?? 0);
  expect(activity.laneIndexByStop).toEqual([0, 0, 0]);
});

test("single attributed author renders one writer lane", () => {
  const activity = buildDocumentHistoryActivity(
    [stop("1", 0, 4), stop("2", 0, 6)],
    [
      segment({ endCounter: 4, peerId: "1", writerUserId: "ada" }),
      // Second device for the same user collapses into Ada's single lane.
      segment({
        endCounter: 6,
        peerId: "2",
        writerKeyFingerprint: "fp-ada-phone",
        writerUserId: "ada",
      }),
    ],
  );

  expect(activity.lanes).toHaveLength(1);
  const lane = activity.lanes[0];
  expect(lane?.kind).toBe("writer");
  if (lane?.kind === "writer") {
    expect(lane.writerUserId).toBe("ada");
    expect(lane.writerKeyFingerprints).toEqual(["fp-ada", "fp-ada-phone"]);
  }
  expect(lane?.totalOps).toBe(10);
  expect(activity.laneIndexByStop).toEqual([0, 0]);
});

test("multi-author history stacks lanes in first-contribution order with separate runs", () => {
  const activity = buildDocumentHistoryActivity(
    [
      stop("1", 0, 5), // Ada
      stop("2", 0, 3), // Bob
      stop("2", 3, 8), // Bob
      stop("1", 5, 15), // Ada
    ],
    [
      segment({ endCounter: 15, peerId: "1", writerUserId: "ada" }),
      segment({
        endCounter: 8,
        peerId: "2",
        writerKeyFingerprint: "fp-bob",
        writerUserId: "bob",
      }),
    ],
  );

  expect(activity.binCount).toBe(4);
  expect(
    activity.lanes.map((lane) =>
      lane.kind === "writer" ? lane.writerUserId : lane.kind,
    ),
  ).toEqual(["ada", "bob"]);
  expect(activity.laneIndexByStop).toEqual([0, 1, 1, 0]);
  // Ada has two separate runs at bins 0 and 3; Bob has one contiguous run at bins 1..2.
  expect(
    activity.lanes[0]?.runs.map(({ endBin, startBin }) => [startBin, endBin]),
  ).toEqual([
    [0, 0],
    [3, 3],
  ]);
  expect(
    activity.lanes[1]?.runs.map(({ endBin, startBin }) => [startBin, endBin]),
  ).toEqual([[1, 2]]);
});

test("mixed attributed and unattributed stops add an unattributed lane at the bottom", () => {
  const activity = buildDocumentHistoryActivity(
    [stop("1", 0, 5), stop("1", 5, 10), stop("2", 0, 3)],
    [
      segment({ endCounter: 5, peerId: "1", writerUserId: "ada" }),
      // A stop split across two signing identities is not credited to either.
      segment({
        endCounter: 8,
        peerId: "1",
        startCounter: 5,
        writerUserId: "ada",
      }),
      segment({
        endCounter: 10,
        peerId: "1",
        startCounter: 8,
        writerKeyFingerprint: "fp-bob",
        writerUserId: "bob",
      }),
    ],
  );

  expect(activity.lanes.map((lane) => lane.kind)).toEqual([
    "writer",
    "unattributed",
  ]);
  expect(activity.laneIndexByStop).toEqual([0, 1, 1]);
  expect(activity.lanes[0]?.totalOps).toBe(5);
  expect(activity.lanes[1]?.totalOps).toBe(8);
});

test("overflow uploaders beyond maxNamedLanes roll into an others lane while keeping top contributors in first-appearance order", () => {
  const stops = [
    stop("1", 0, 2), // user-1 (2 ops — small, rolled into others)
    stop("2", 0, 20), // user-2 (20 ops — kept, 1st visible)
    stop("3", 0, 30), // user-3 (30 ops — kept, 2nd visible)
    stop("4", 0, 1), // user-4 (1 op — rolled into others)
  ];
  const segments = [
    segment({ endCounter: 2, peerId: "1", writerUserId: "user-1" }),
    segment({
      endCounter: 20,
      peerId: "2",
      writerKeyFingerprint: "fp-2",
      writerUserId: "user-2",
    }),
    segment({
      endCounter: 30,
      peerId: "3",
      writerKeyFingerprint: "fp-3",
      writerUserId: "user-3",
    }),
    segment({
      endCounter: 1,
      peerId: "4",
      writerKeyFingerprint: "fp-4",
      writerUserId: "user-4",
    }),
  ];

  const activity = buildDocumentHistoryActivity(stops, segments, {
    maxNamedLanes: 2,
  });

  expect(activity.lanes.map((lane) => lane.id)).toEqual([
    "writer:user-2",
    "writer:user-3",
    "others",
  ]);
  const others = activity.lanes[2];
  expect(others?.kind).toBe("others");
  if (others?.kind === "others") {
    expect(others.otherWriterCount).toBe(2);
  }
  expect(others?.totalOps).toBe(3);
  expect(activity.laneIndexByStop).toEqual([2, 0, 1, 2]);
});

test("long histories bucket stops into maxBins columns and sum ops per lane per bin", () => {
  const stops = Array.from({ length: 100 }, (_, index) =>
    stop(index % 2 === 0 ? "1" : "2", index, index + 2),
  );
  const segments = [
    segment({ endCounter: 200, peerId: "1", writerUserId: "ada" }),
    segment({
      endCounter: 200,
      peerId: "2",
      writerKeyFingerprint: "fp-bob",
      writerUserId: "bob",
    }),
  ];

  const activity = buildDocumentHistoryActivity(stops, segments, {
    maxBins: 10,
  });

  expect(activity.binCount).toBe(10);
  expect(activity.lanes).toHaveLength(2);
  // Both authors edited in every bucket of 10 stops, so both span 0..9 continuously.
  expect(activity.lanes[0]?.runs).toHaveLength(1);
  expect(activity.lanes[0]?.runs[0]?.startBin).toBe(0);
  expect(activity.lanes[0]?.runs[0]?.endBin).toBe(9);
  expect(activity.lanes[1]?.runs).toHaveLength(1);
  expect(activity.lanes[1]?.runs[0]?.startBin).toBe(0);
  expect(activity.lanes[1]?.runs[0]?.endBin).toBe(9);
});

test("every stop's playhead progress lands inside the bin carrying that stop when bucketed", () => {
  // 100 stops bucketed into 72 bins; isolate one writer on stop 90 (near the end)
  // and verify its bin contains playhead progress 90 / 99.
  const stops = Array.from({ length: 100 }, (_, index) =>
    index === 90 ? stop("solo", 0, 5) : stop("main", index, index + 1),
  );
  const segments = [
    segment({ endCounter: 200, peerId: "main", writerUserId: "ada" }),
    segment({
      endCounter: 5,
      peerId: "solo",
      writerKeyFingerprint: "fp-bob",
      writerUserId: "bob",
    }),
  ];

  const activity = buildDocumentHistoryActivity(stops, segments, {
    maxBins: 72,
  });
  const bobLane = activity.lanes.find(
    (lane) => lane.kind === "writer" && lane.writerUserId === "bob",
  );
  const run = bobLane?.runs[0];
  expect(run).toBeDefined();
  if (!run) return;
  const progress = 90 / 99;
  expect(progress).toBeGreaterThanOrEqual(run.startBin / activity.binCount);
  expect(progress).toBeLessThanOrEqual((run.endBin + 1) / activity.binCount);
});
