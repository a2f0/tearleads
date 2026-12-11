import { type RefObject, useEffect, useEffectEvent, useRef } from "react";
import { flushSync } from "react-dom";
import {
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
 * The elements from `target` up to `surface` that the wheel scrolls
 * vertically: their content overflows and their overflow-y lets it scroll.
 */
function listVerticalScrollers(
  target: EventTarget | null,
  surface: HTMLElement,
): Element[] {
  const scrollers: Element[] = [];
  let node = target instanceof Element ? target : null;
  while (node && surface.contains(node)) {
    if (node.scrollHeight > node.clientHeight) {
      const { overflowY } = getComputedStyle(node);
      if (overflowY === "auto" || overflowY === "scroll") scrollers.push(node);
    }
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

/**
 * Whether a vertical wheel may step the period here, and the scrollers under
 * the pointer that are already at their end in its direction. Only a mostly
 * vertical movement can step, so no other wheel reads the layout.
 */
function readVerticalStep(params: {
  readonly delta: CalendarSwipeDelta;
  readonly surface: HTMLElement;
  readonly target: EventTarget | null;
  readonly vertical: boolean;
}): { readonly scrollers: Element[]; readonly stepsVertically: boolean } {
  const { delta, surface, target, vertical } = params;
  const { deltaX, deltaY } = delta;
  if (!vertical || deltaY === 0 || Math.abs(deltaX) > Math.abs(deltaY)) {
    return { scrollers: [], stepsVertically: false };
  }
  const direction = deltaY > 0 ? 1 : -1;
  const scrollers = listVerticalScrollers(target, surface);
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
        surface: element,
        target: event.target,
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
