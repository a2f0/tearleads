import { describe, expect, test } from "bun:test";
import {
  beginsCalendarSwipeGesture,
  CALENDAR_SWIPE_GESTURE_GAP_MS,
  CALENDAR_SWIPE_THRESHOLD_PX,
  type CalendarSwipeState,
  claimsCalendarSwipeWheel,
  enteredCalendarSwipeStep,
  INITIAL_CALENDAR_SWIPE_STATE,
  transitionCalendarSwipe,
  wheelDeltaToPixels,
} from "./calendarSwipeMachine";

type Wheel = readonly [
  deltaX: number,
  deltaY: number,
  timeStamp: number,
  stepsVertically?: boolean,
];

/** Feeds wheel events through the machine, returning each step it entered. */
function run(
  wheels: ReadonlyArray<Wheel>,
  from: CalendarSwipeState = INITIAL_CALENDAR_SWIPE_STATE,
) {
  let state = from;
  const steps: Array<-1 | 1> = [];
  const claimed: boolean[] = [];
  for (const [deltaX, deltaY, timeStamp, stepsVertically = false] of wheels) {
    const next = transitionCalendarSwipe(state, {
      deltaX,
      deltaY,
      stepsVertically,
      timeStamp,
      type: "wheel",
    });
    const step = enteredCalendarSwipeStep(state, next);
    if (step !== null) steps.push(step);
    claimed.push(claimsCalendarSwipeWheel(next, { deltaX, deltaY }));
    state = next;
  }
  return { claimed, state, steps };
}

/** A swipe of `count` events of `deltaX` each, 16 ms apart from `start`. */
function swipe(deltaX: number, count: number, start: number): Wheel[] {
  return Array.from({ length: count }, (_, index) => [
    deltaX,
    0,
    start + index * 16,
  ]);
}

describe("calendar swipe machine", () => {
  test("a leftward swipe steps to the next period once, momentum included", () => {
    const { claimed, state, steps } = run(swipe(12, 30, 0));
    expect(steps).toEqual([1]);
    expect(state.status).toBe("navigated");
    expect(claimed.every(Boolean)).toBe(true);
  });

  test("a rightward swipe steps to the previous period", () => {
    expect(run(swipe(-12, 10, 0)).steps).toEqual([-1]);
  });

  test("a swipe shorter than the threshold does not navigate", () => {
    const { state, steps } = run(swipe(CALENDAR_SWIPE_THRESHOLD_PX - 1, 1, 0));
    expect(steps).toEqual([]);
    expect(state.status).toBe("horizontal");
  });

  test("one large horizontal wheel notch navigates at once", () => {
    expect(run([[100, 0, 0]]).steps).toEqual([1]);
  });

  test("separate swipes each step once", () => {
    const second = 30 * 16 + CALENDAR_SWIPE_GESTURE_GAP_MS + 1;
    const { steps } = run([
      ...swipe(12, 30, 0),
      ...swipe(12, 30, second),
      ...swipe(-100, 1, second + 30 * 16 + CALENDAR_SWIPE_GESTURE_GAP_MS + 1),
    ]);
    expect(steps).toEqual([1, 1, -1]);
  });

  test("a pause no longer than the gap keeps the same swipe", () => {
    const { steps } = run([
      ...swipe(30, 2, 0),
      [30, 0, 16 + CALENDAR_SWIPE_GESTURE_GAP_MS],
    ]);
    expect(steps).toEqual([1]);
  });

  test("small horizontal drifts across separate gestures do not add up", () => {
    const half = CALENDAR_SWIPE_THRESHOLD_PX / 2 + 1;
    const { steps } = run([
      [half, 0, 0],
      [half, 0, CALENDAR_SWIPE_GESTURE_GAP_MS + 1],
    ]);
    expect(steps).toEqual([]);
  });

  test("a vertical scroll with sideways jitter never navigates", () => {
    const { claimed, state, steps } = run([
      [0, 20, 0],
      [4, 3, 16],
      [0, 20, 32],
      [5, 4, 48],
      [0, 20, 64],
    ]);
    expect(steps).toEqual([]);
    expect(state.status).toBe("vertical");
    // Only the jitter itself is held back while its axis is unclear.
    expect(claimed).toEqual([false, true, false, true, false]);
  });

  test("a sideways start that turns vertical is released as a scroll", () => {
    const { claimed, state, steps } = run([
      [3, 1, 0],
      [0, 20, 16],
      [0, 20, 32],
    ]);
    expect(steps).toEqual([]);
    expect(state.status).toBe("vertical");
    expect(claimed).toEqual([true, false, false]);
  });

  test("a vertical scroll right after a swipe scrolls and does not step", () => {
    const { claimed, steps } = run([
      ...swipe(30, 2, 0),
      [0, 20, 48],
      [1, 20, 64],
      [12, 2, 80],
    ]);
    expect(steps).toEqual([1]);
    expect(claimed).toEqual([true, true, false, false, true]);
  });

  test("a swipe right after a vertical scroll steps", () => {
    const { claimed, steps } = run([
      [0, 20, 0],
      [0, 20, 16],
      ...swipe(30, 2, 32),
    ]);
    expect(steps).toEqual([1]);
    expect(claimed).toEqual([false, false, true, true]);
  });

  test("a vertical wheel steps at once where the view allows it", () => {
    // A slow macOS mouse-wheel notch reports about 4 px.
    expect(run([[0, 4, 0, true]]).steps).toEqual([1]);
    expect(run([[0, -4, 0, true]]).steps).toEqual([-1]);
    expect(run([[0, 120, 0]]).steps).toEqual([]);
  });

  test("a vertical step spends and claims the rest of its gesture", () => {
    const { claimed, state, steps } = run([
      [0, 3, 0, true],
      [0, 20, 16, true],
      [4, 1, 32, true],
      [0, 20, 48, true],
    ]);
    expect(steps).toEqual([1]);
    expect(state).toMatchObject({ axis: "vertical", status: "navigated" });
    expect(claimed.every(Boolean)).toBe(true);
  });

  test("separate wheel notches each step", () => {
    const gap = CALENDAR_SWIPE_GESTURE_GAP_MS + 1;
    const { steps } = run([
      [0, 4, 0, true],
      [0, 4, gap, true],
      [0, -4, 2 * gap, true],
    ]);
    expect(steps).toEqual([1, 1, -1]);
  });

  test("a scroll that reaches the end of the grid does not step until a new gesture", () => {
    const end = 64 + CALENDAR_SWIPE_GESTURE_GAP_MS + 1;
    const { claimed, steps } = run([
      [0, 20, 0, false],
      [0, 20, 16, false],
      [0, 20, 32, true],
      [0, 20, 48, true],
      [0, 20, end, true],
    ]);
    expect(steps).toEqual([1]);
    expect(claimed).toEqual([false, false, false, false, true]);
  });

  test("a vertical step leaves a horizontal swipe's threshold alone", () => {
    const { steps } = run([[CALENDAR_SWIPE_THRESHOLD_PX - 1, 0, 0, true]]);
    expect(steps).toEqual([]);
  });

  test("only a wheel after a quiet gap begins a gesture", () => {
    const { state } = run([[0, 20, 100]]);
    expect(beginsCalendarSwipeGesture(INITIAL_CALENDAR_SWIPE_STATE, 0)).toBe(
      true,
    );
    expect(
      beginsCalendarSwipeGesture(state, 100 + CALENDAR_SWIPE_GESTURE_GAP_MS),
    ).toBe(false);
    expect(
      beginsCalendarSwipeGesture(state, 101 + CALENDAR_SWIPE_GESTURE_GAP_MS),
    ).toBe(true);
  });

  test("wheel events without movement leave the machine idle", () => {
    const { claimed, state } = run([[0, 0, 0]]);
    expect(state).toEqual(INITIAL_CALENDAR_SWIPE_STATE);
    expect(claimed).toEqual([false]);
  });

  test("line and page deltas convert to pixels", () => {
    expect(wheelDeltaToPixels(3, 0)).toBe(3);
    expect(wheelDeltaToPixels(3, 1)).toBe(48);
    expect(
      Math.abs(wheelDeltaToPixels(1, 2)) >= CALENDAR_SWIPE_THRESHOLD_PX,
    ).toBe(true);
  });
});
