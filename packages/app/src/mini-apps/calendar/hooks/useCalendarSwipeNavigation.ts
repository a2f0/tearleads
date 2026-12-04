import { type RefObject, useEffect, useEffectEvent, useRef } from "react";
import {
  type CalendarSwipeState,
  claimsCalendarSwipeWheel,
  enteredCalendarSwipeStep,
  INITIAL_CALENDAR_SWIPE_STATE,
  transitionCalendarSwipe,
  wheelDeltaToPixels,
} from "../model/calendarSwipeMachine";

/**
 * Steps to the previous or next period when a two-finger horizontal trackpad
 * swipe (or a horizontal wheel) lands on the returned element.
 */
export function useCalendarSwipeNavigation<T extends HTMLElement>(params: {
  readonly onNext: () => void;
  readonly onPrev: () => void;
}): RefObject<T | null> {
  const ref = useRef<T | null>(null);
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
      // Trackpad pinch-zoom arrives as a wheel event with ctrlKey set, and
      // modified or already-handled wheels belong to someone else.
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey
      ) {
        return;
      }
      const delta = {
        deltaX: wheelDeltaToPixels(event.deltaX, event.deltaMode),
        deltaY: wheelDeltaToPixels(event.deltaY, event.deltaMode),
      };
      const next = transitionCalendarSwipe(state, {
        ...delta,
        timeStamp: event.timeStamp,
        type: "wheel",
      });
      const direction = enteredCalendarSwipeStep(state, next);
      state = next;
      if (claimsCalendarSwipeWheel(next, delta) && event.cancelable) {
        event.preventDefault();
      }
      if (direction !== null) step(direction);
    };

    element.addEventListener("wheel", handleWheel, { passive: false });
    return () => element.removeEventListener("wheel", handleWheel);
  }, []);

  return ref;
}
