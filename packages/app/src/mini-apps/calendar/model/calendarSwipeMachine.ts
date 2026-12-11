// Recognizes a two-finger horizontal trackpad swipe (a stream of wheel events)
// as one step to the previous or next period. Trackpads report a swipe, and
// its momentum after the fingers lift, as many small wheel deltas; a gesture
// ends when no wheel event arrives for CALENDAR_SWIPE_GESTURE_GAP_MS.
//
// Where the view opts in, a vertical wheel steps too: a gesture whose first
// movement is vertical, when nothing under the pointer can scroll that way,
// steps at once. One mouse-wheel notch is one gesture, and a slow notch on
// macOS reports only about 4 px, so a vertical step has no travel threshold.

export const CALENDAR_SWIPE_THRESHOLD_PX = 50;
export const CALENDAR_SWIPE_GESTURE_GAP_MS = 150;

const LINE_HEIGHT_PX = 16;
const PAGE_SIZE_PX = 400;

export type CalendarSwipeDirection = -1 | 1;

export type CalendarSwipeAxis = "horizontal" | "vertical";

export type CalendarSwipeState =
  | { readonly status: "idle" }
  | {
      readonly gestureStartedAt: number;
      readonly lastEventAt: number;
      readonly status: "horizontal";
      readonly sumX: number;
      readonly sumY: number;
    }
  | { readonly lastEventAt: number; readonly status: "vertical" }
  | {
      readonly axis: CalendarSwipeAxis;
      readonly direction: CalendarSwipeDirection;
      readonly gestureStartedAt: number;
      readonly lastEventAt: number;
      readonly status: "navigated";
    };

export interface CalendarSwipeDelta {
  readonly deltaX: number;
  readonly deltaY: number;
}

export interface CalendarSwipeWheelEvent extends CalendarSwipeDelta {
  /**
   * Whether this event's vertical movement may step: the view steps on
   * vertical wheels and nothing under the pointer can scroll that way. Read
   * only when the event begins a gesture.
   */
  readonly stepsVertically: boolean;
  readonly timeStamp: number;
  readonly type: "wheel";
}

function isHorizontal(delta: CalendarSwipeDelta): boolean {
  return Math.abs(delta.deltaX) > Math.abs(delta.deltaY);
}

export const INITIAL_CALENDAR_SWIPE_STATE: CalendarSwipeState = {
  status: "idle",
};

/** Converts a wheel delta reported in lines or pages to pixels. */
export function wheelDeltaToPixels(delta: number, deltaMode: number): number {
  if (deltaMode === 1) return delta * LINE_HEIGHT_PX;
  if (deltaMode === 2) return delta * PAGE_SIZE_PX;
  return delta;
}

function trackHorizontal(params: {
  readonly gestureStartedAt: number;
  readonly lastEventAt: number;
  readonly sumX: number;
  readonly sumY: number;
}): CalendarSwipeState {
  const { gestureStartedAt, lastEventAt, sumX, sumY } = params;
  // A gesture that began sideways but travels mostly vertically is a scroll.
  if (Math.abs(sumY) > Math.abs(sumX)) {
    return { lastEventAt, status: "vertical" };
  }
  if (Math.abs(sumX) >= CALENDAR_SWIPE_THRESHOLD_PX) {
    // Fingers moving left scroll right (positive deltaX): the next period.
    return {
      axis: "horizontal",
      direction: sumX > 0 ? 1 : -1,
      gestureStartedAt,
      lastEventAt,
      status: "navigated",
    };
  }
  return { gestureStartedAt, lastEventAt, status: "horizontal", sumX, sumY };
}

function startGesture(event: CalendarSwipeWheelEvent): CalendarSwipeState {
  const { deltaX, deltaY, timeStamp } = event;
  if (deltaX === 0 && deltaY === 0) {
    return INITIAL_CALENDAR_SWIPE_STATE;
  }
  if (isHorizontal(event)) {
    return trackHorizontal({
      gestureStartedAt: timeStamp,
      lastEventAt: timeStamp,
      sumX: deltaX,
      sumY: deltaY,
    });
  }
  if (event.stepsVertically) {
    // Wheeling down (positive deltaY) moves to the next period.
    return {
      axis: "vertical",
      direction: deltaY > 0 ? 1 : -1,
      gestureStartedAt: timeStamp,
      lastEventAt: timeStamp,
      status: "navigated",
    };
  }
  return { lastEventAt: timeStamp, status: "vertical" };
}

/** Whether a wheel event at `timeStamp` begins a new gesture. */
export function beginsCalendarSwipeGesture(
  state: CalendarSwipeState,
  timeStamp: number,
): boolean {
  return (
    state.status === "idle" ||
    timeStamp - state.lastEventAt > CALENDAR_SWIPE_GESTURE_GAP_MS
  );
}

export function transitionCalendarSwipe(
  state: CalendarSwipeState,
  event: CalendarSwipeWheelEvent,
): CalendarSwipeState {
  if (beginsCalendarSwipeGesture(state, event.timeStamp)) {
    return startGesture(event);
  }
  switch (state.status) {
    case "idle":
      // Always begins a gesture above; listed so the switch stays closed.
      return startGesture(event);
    case "horizontal":
      return trackHorizontal({
        gestureStartedAt: state.gestureStartedAt,
        lastEventAt: event.timeStamp,
        sumX: state.sumX + event.deltaX,
        sumY: state.sumY + event.deltaY,
      });
    case "navigated":
      // One step per swipe: the rest of the swipe and its momentum is spent.
      return { ...state, lastEventAt: event.timeStamp };
    case "vertical":
      // A swipe can follow a scroll with no pause (touching the trackpad
      // stops the scroll's momentum), so sideways motion starts a new one.
      // A scroll stays one, though: reaching the end of the grid partway
      // through does not step until a new gesture begins.
      return isHorizontal(event)
        ? startGesture(event)
        : { lastEventAt: event.timeStamp, status: "vertical" };
  }
}

/**
 * The step to take on entering `navigated`: once per swipe, including a new
 * swipe that navigates on its first event right after an earlier one did.
 */
export function enteredCalendarSwipeStep(
  previous: CalendarSwipeState,
  next: CalendarSwipeState,
): CalendarSwipeDirection | null {
  if (next.status !== "navigated") return null;
  if (
    previous.status === "navigated" &&
    previous.gestureStartedAt === next.gestureStartedAt
  ) {
    return null;
  }
  return next.direction;
}

/**
 * Whether the view should cancel the wheel event's default action. A
 * horizontal swipe is the calendar's, so the browser must not also treat it
 * as a back/forward history swipe; a vertical one scrolls the grid as usual,
 * including a scroll begun right after a swipe stepped. A gesture that
 * stepped vertically is the calendar's to its end, so its momentum does not
 * scroll the new period.
 */
export function claimsCalendarSwipeWheel(
  state: CalendarSwipeState,
  delta: CalendarSwipeDelta,
): boolean {
  switch (state.status) {
    case "horizontal":
      return true;
    case "navigated":
      return (
        state.axis === "vertical" ||
        Math.abs(delta.deltaY) <= Math.abs(delta.deltaX)
      );
    case "idle":
    case "vertical":
      return false;
  }
}
