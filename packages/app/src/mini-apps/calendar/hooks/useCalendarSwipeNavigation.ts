import { type RefObject, useEffect, useEffectEvent, useRef } from "react";
import { flushSync } from "react-dom";
import {
  beginsCalendarSwipeGesture,
  type CalendarSwipeDelta,
  type CalendarSwipeDirection,
  type CalendarSwipeState,
  claimsCalendarSwipeWheel,
  enteredCalendarSwipeStep,
  INITIAL_CALENDAR_SWIPE_STATE,
  transitionCalendarSwipe,
  wheelDeltaToPixels,
} from "../model/calendarSwipeMachine";

/**
 * Trackpad pinch-zoom arrives as a wheel event with ctrlKey set, and
 * modified or already-handled wheels belong to someone else.
 */
function isForeignWheel(event: WheelEvent): boolean {
  return (
    event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey
  );
}

/**
 * The elements from `target` up to `surface` whose overflow-y lets the wheel
 * scroll them, including any whose content fits for now: the period a step
 * renders into one may overflow it.
 */
function listVerticalScrollers(
  target: EventTarget | null,
  surface: HTMLElement,
): Element[] {
  const scrollers: Element[] = [];
  let node = target instanceof Element ? target : null;
  while (node && surface.contains(node)) {
    const { overflowY } = getComputedStyle(node);
    if (overflowY === "auto" || overflowY === "scroll") scrollers.push(node);
    node = node.parentElement;
  }
  return scrollers;
}

function canScroll(
  element: Element,
  direction: CalendarSwipeDirection,
): boolean {
  if (direction < 0) return element.scrollTop > 0;
  // Fractional layouts can leave the bottom a pixel short of scrollHeight.
  return element.scrollTop < element.scrollHeight - element.clientHeight - 1;
}

interface CalendarVerticalStep {
  readonly scrollers: ReadonlyArray<Element>;
  readonly stepsVertically: boolean;
}

const NO_VERTICAL_STEP: CalendarVerticalStep = {
  scrollers: [],
  stepsVertically: false,
};

/**
 * Whether a vertical wheel may step the period here, and the scrollers under
 * the pointer that are already at their end in its direction. Only a mostly
 * vertical wheel that begins a gesture can step, so no other wheel reads the
 * layout, and a stream of trackpad events reads it once.
 */
function readVerticalStep(params: {
  readonly delta: CalendarSwipeDelta;
  readonly event: WheelEvent;
  readonly state: CalendarSwipeState;
  readonly surface: HTMLElement;
  readonly vertical: boolean;
}): CalendarVerticalStep {
  const { delta, event, state, surface, vertical } = params;
  const { deltaX, deltaY } = delta;
  if (
    !vertical ||
    deltaY === 0 ||
    Math.abs(deltaX) > Math.abs(deltaY) ||
    !beginsCalendarSwipeGesture(state, event.timeStamp)
  ) {
    return NO_VERTICAL_STEP;
  }
  const direction = deltaY > 0 ? 1 : -1;
  const scrollers = listVerticalScrollers(event.target, surface);
  return {
    scrollers,
    stepsVertically: !scrollers.some((scroller) =>
      canScroll(scroller, direction),
    ),
  };
}

/**
 * Wheeling past the end of a scrolled grid continues into the next period
 * from its top, or into the previous one from its bottom.
 */
function scrollToEnteredEnd(
  scrollers: ReadonlyArray<Element>,
  direction: CalendarSwipeDirection,
): void {
  for (const scroller of scrollers) {
    scroller.scrollTop =
      direction > 0 ? 0 : scroller.scrollHeight - scroller.clientHeight;
  }
}

/**
 * Steps to the previous or next period when a two-finger horizontal trackpad
 * swipe (or a horizontal wheel) lands on the returned element. With
 * `vertical`, a vertical wheel steps too wherever nothing under the pointer
 * can scroll that way, and a scrolled grid then shows the new period from
 * the end it was entered at.
 */
export function useCalendarSwipeNavigation<T extends HTMLElement>(params: {
  readonly onNext: () => void;
  readonly onPrev: () => void;
  readonly vertical?: boolean;
}): RefObject<T | null> {
  const ref = useRef<T | null>(null);
  const vertical = params.vertical ?? false;
  const step = useEffectEvent((direction: -1 | 1) => {
    if (direction > 0) params.onNext();
    else params.onPrev();
  });

  // React attaches wheel listeners passively, so an onWheel prop could not
  // stop the browser from also reading a horizontal swipe as history
  // back/forward; attach a cancelable listener directly.
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    let state: CalendarSwipeState = INITIAL_CALENDAR_SWIPE_STATE;

    const handleWheel = (event: WheelEvent) => {
      if (isForeignWheel(event)) return;
      const delta: CalendarSwipeDelta = {
        deltaX: wheelDeltaToPixels(event.deltaX, event.deltaMode),
        deltaY: wheelDeltaToPixels(event.deltaY, event.deltaMode),
      };
      const { scrollers, stepsVertically } = readVerticalStep({
        delta,
        event,
        state,
        surface: element,
        vertical,
      });
      const next = transitionCalendarSwipe(state, {
        ...delta,
        stepsVertically,
        timeStamp: event.timeStamp,
        type: "wheel",
      });
      const direction = enteredCalendarSwipeStep(state, next);
      state = next;
      if (claimsCalendarSwipeWheel(next, delta) && event.cancelable) {
        event.preventDefault();
      }
      if (direction === null) return;
      if (next.status === "navigated" && next.axis === "vertical") {
        // Render the new period first: a month whose last row overflows
        // further has a different bottom than the one it replaces.
        flushSync(() => step(direction));
        scrollToEnteredEnd(scrollers, direction);
        return;
      }
      step(direction);
    };

    element.addEventListener("wheel", handleWheel, { passive: false });
    return () => element.removeEventListener("wheel", handleWheel);
  }, [vertical]);

  return ref;
}
