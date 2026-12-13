import { expect, test } from "bun:test";
import {
  INITIAL_LISTING_RETRY_STATE,
  type ListingRetryEvent,
  type ListingRetryState,
  transitionListingRetry,
} from "./listingRetryMachine";

const idle = INITIAL_LISTING_RETRY_STATE;
const pausing = (turn: number, unansweredAsks: number): ListingRetryState => ({
  status: "pausing",
  turn,
  unansweredAsks,
});
const idleAfter = (
  turn: number,
  unansweredAsks: number,
): ListingRetryState => ({
  status: "idle",
  turn,
  unansweredAsks,
});

const run = (events: ReadonlyArray<ListingRetryEvent>, from = idle) =>
  events.reduce(transitionListingRetry, from);

test.each<[string, ListingRetryState, ListingRetryEvent, ListingRetryState]>([
  ["idle + unanswered", idle, { type: "unanswered" }, pausing(0, 1)],
  [
    "pausing + its pause ending takes a turn and keeps the count",
    pausing(0, 1),
    { turn: 0, type: "pause-ended" },
    idleAfter(1, 1),
  ],
  [
    "idle after a pause + unanswered lengthens the next pause",
    idleAfter(1, 1),
    { type: "unanswered" },
    pausing(1, 2),
  ],
  [
    "idle after a pause + answered starts the pauses over",
    idleAfter(1, 2),
    { type: "answered" },
    idleAfter(1, 0),
  ],
  ["pausing + reset", pausing(2, 3), { type: "reset" }, idleAfter(2, 0)],
  [
    "idle with a count + reset",
    idleAfter(2, 3),
    { type: "reset" },
    idleAfter(2, 0),
  ],
])("%s", (_name, state, event, next) => {
  expect(transitionListingRetry(state, event)).toEqual(next);
});

test.each<[string, ListingRetryState, ListingRetryEvent]>([
  [
    "pausing + unanswered (one pause at a time)",
    pausing(0, 1),
    { type: "unanswered" },
  ],
  ["pausing + answered", pausing(0, 1), { type: "answered" }],
  [
    "pausing + an earlier pause ending",
    pausing(1, 2),
    { turn: 0, type: "pause-ended" },
  ],
  ["idle + pause-ended", idle, { turn: 0, type: "pause-ended" }],
  ["idle + answered", idle, { type: "answered" }],
  ["idle + reset", idle, { type: "reset" }],
])("%s is ignored (same reference)", (_name, state, event) => {
  expect(transitionListingRetry(state, event)).toBe(state);
});

test("a pause cut short by a reset cannot end the pause that follows it", () => {
  const second = run([
    { type: "unanswered" },
    { turn: 0, type: "pause-ended" },
    { type: "unanswered" },
    { type: "reset" },
    { type: "unanswered" },
  ]);
  // The reset kept the turn, so the pause it cut short and the one after it
  // share it; the hook clears the first pause's timer when the state leaves.
  expect(second).toEqual(pausing(1, 1));
  expect(run([{ turn: 0, type: "pause-ended" }], second)).toBe(second);
  expect(run([{ turn: 1, type: "pause-ended" }], second)).toEqual(
    idleAfter(2, 1),
  );
});
