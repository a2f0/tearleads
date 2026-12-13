import { expect, test } from "bun:test";
import {
  initialListingRetryState,
  type ListingRetryEvent,
  type ListingRetryState,
  transitionListingRetry,
} from "./listingRetryMachine";

const idle = (
  turn = 0,
  unansweredAsks = 0,
  pauses = turn,
): ListingRetryState => ({ pauses, status: "idle", turn, unansweredAsks });
const pausing = (
  pauses: number,
  unansweredAsks: number,
  turn = pauses - 1,
): ListingRetryState => ({ pauses, status: "pausing", turn, unansweredAsks });
const inactive = (pauses = 0, turn = 0): ListingRetryState => ({
  pauses,
  status: "inactive",
  turn,
});

const run = (events: ReadonlyArray<ListingRetryEvent>, from = idle()) =>
  events.reduce(transitionListingRetry, from);

test("the machine starts idle when asking can succeed, and inactive otherwise", () => {
  expect(initialListingRetryState(true)).toEqual(idle());
  expect(initialListingRetryState(false)).toEqual(inactive());
});

test.each<[string, ListingRetryState, ListingRetryEvent, ListingRetryState]>([
  ["idle + unanswered", idle(), { type: "unanswered" }, pausing(1, 1)],
  [
    "pausing + its pause ending takes a turn and keeps the count",
    pausing(1, 1),
    { pause: 1, type: "pause-ended" },
    idle(1, 1),
  ],
  [
    "idle after a pause + unanswered lengthens the next pause",
    idle(1, 1),
    { type: "unanswered" },
    pausing(2, 2),
  ],
  [
    "idle after a pause + answered starts the pauses over",
    idle(1, 2),
    { type: "answered" },
    idle(1, 0),
  ],
  [
    "pausing + deactivated",
    pausing(3, 3),
    { type: "deactivated" },
    inactive(3, 2),
  ],
  ["idle + deactivated", idle(2, 3), { type: "deactivated" }, inactive(2, 2)],
  [
    "inactive + activated starts the pauses over",
    inactive(3, 2),
    { type: "activated" },
    idle(2, 0, 3),
  ],
])("%s", (_name, state, event, next) => {
  expect(transitionListingRetry(state, event)).toEqual(next);
});

test.each<[string, ListingRetryState, ListingRetryEvent]>([
  [
    "pausing + unanswered (one pause at a time)",
    pausing(1, 1),
    { type: "unanswered" },
  ],
  ["pausing + answered", pausing(1, 1), { type: "answered" }],
  [
    "pausing + an earlier pause ending",
    pausing(2, 2),
    { pause: 1, type: "pause-ended" },
  ],
  ["pausing + activated", pausing(1, 1), { type: "activated" }],
  ["idle + pause-ended", idle(), { pause: 0, type: "pause-ended" }],
  ["idle + answered", idle(), { type: "answered" }],
  ["idle + activated", idle(), { type: "activated" }],
  // An ask that settles after a sign-out starts no pause and keeps no count.
  ["inactive + unanswered", inactive(), { type: "unanswered" }],
  ["inactive + answered", inactive(), { type: "answered" }],
  ["inactive + pause-ended", inactive(1, 0), { pause: 1, type: "pause-ended" }],
  ["inactive + deactivated", inactive(), { type: "deactivated" }],
])("%s is ignored (same reference)", (_name, state, event) => {
  expect(transitionListingRetry(state, event)).toBe(state);
});

test("a pause dropped by a sign-out cannot end the pause that follows it", () => {
  const second = run([
    { type: "unanswered" },
    { type: "deactivated" },
    { type: "activated" },
    { type: "unanswered" },
  ]);
  expect(second).toEqual(pausing(2, 1, 0));
  // The dropped pause's timer, had it survived, carries its own tag.
  expect(run([{ pause: 1, type: "pause-ended" }], second)).toBe(second);
  expect(run([{ pause: 2, type: "pause-ended" }], second)).toEqual(
    idle(1, 1, 2),
  );
});
