import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";
import {
  finishSheetMotion,
  INITIAL_SHEET_MOTION_STATE,
  planSheetMotion,
  type SheetMotionAnimation,
  type SheetMotionState,
} from "./sheetMotionMachine";

const OPEN_DURATION_MS = 220;
const CLOSE_DURATION_MS = 180;
const OPEN_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
const CLOSE_EASING = "cubic-bezier(0.4, 0, 0.2, 1)";
const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

interface SheetMotionProps {
  readonly dragOffset: number;
  readonly dragging: boolean;
  readonly drawerOpen: boolean;
  readonly raised: boolean;
}

interface ActiveSheetAnimation {
  readonly animation: Animation;
  readonly fromY: number;
}

interface SheetMotionRefs {
  readonly animationRef: RefObject<ActiveSheetAnimation | null>;
  readonly cleanupObserversRef: RefObject<(() => void) | null>;
  readonly latestPropsRef: RefObject<SheetMotionProps>;
  readonly stateRef: RefObject<SheetMotionState>;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(REDUCED_MOTION_QUERY).matches
  );
}

function readActiveTranslateY(
  element: HTMLElement,
  active: ActiveSheetAnimation | null,
): number {
  if (!active) {
    return 0;
  }
  const transform = getComputedStyle(element).transform;
  if (!transform || transform === "none") {
    // A pending animation retargeted before its first frame (or a test stub)
    // has not progressed past `fromY`.
    return active.fromY;
  }
  if (typeof DOMMatrixReadOnly === "function") {
    const matrix = new DOMMatrixReadOnly(transform);
    return Number.isFinite(matrix.m42) ? matrix.m42 : active.fromY;
  }
  const match = /^matrix\([^,]+,[^,]+,[^,]+,[^,]+,[^,]+,\s*([^)]+)\)$/u.exec(
    transform,
  );
  const parsed = match ? Number.parseFloat(match[1] ?? "0") : active.fromY;
  return Number.isFinite(parsed) ? parsed : active.fromY;
}

function stopAnimation(
  animationRef: RefObject<ActiveSheetAnimation | null>,
  sheet: HTMLElement | null,
): void {
  const active = animationRef.current;
  if (active) {
    animationRef.current = null;
    active.animation.onfinish = null;
    active.animation.oncancel = null;
    active.animation.cancel();
  }
  sheet?.removeAttribute("data-animating");
}

function disconnectObservers(
  cleanupObserversRef: RefObject<(() => void) | null>,
): void {
  cleanupObserversRef.current?.();
  cleanupObserversRef.current = null;
}

function ensureLayoutObservers(
  pane: HTMLElement,
  sheet: HTMLElement,
  cleanupObserversRef: RefObject<(() => void) | null>,
  onResize: () => void,
): void {
  if (cleanupObserversRef.current !== null) {
    return;
  }
  const observer =
    typeof ResizeObserver === "function" ? new ResizeObserver(onResize) : null;
  observer?.observe(pane);
  observer?.observe(sheet);
  window.addEventListener("resize", onResize);
  cleanupObserversRef.current = () => {
    observer?.disconnect();
    window.removeEventListener("resize", onResize);
  };
}

function settleWithoutAnimation(
  current: SheetMotionProps,
  layoutTop: number,
): SheetMotionState {
  if (current.dragging) {
    return {
      dragOffset: current.dragOffset,
      layoutTop,
      raised: current.raised,
      status: "dragging",
    };
  }
  return current.drawerOpen
    ? { layoutTop, raised: current.raised, status: "open" }
    : { status: "closed" };
}

function runSheetAnimation(
  sheet: HTMLElement,
  spec: SheetMotionAnimation,
  isRetarget: boolean,
  refs: SheetMotionRefs,
): void {
  const duration = spec.kind === "open" ? OPEN_DURATION_MS : CLOSE_DURATION_MS;
  const easing = spec.kind === "open" ? OPEN_EASING : CLOSE_EASING;
  sheet.setAttribute("data-animating", "true");
  const animation = sheet.animate(
    [
      { transform: `translateY(${spec.fromY}px)` },
      { transform: `translateY(${spec.toY}px)` },
    ],
    { duration, easing },
  );
  // On a mid-flight retarget the layer is already rasterized; anchoring
  // startTime immediately avoids a 1-frame pending pause between curves.
  if (
    isRetarget &&
    typeof document !== "undefined" &&
    typeof document.timeline?.currentTime === "number"
  ) {
    animation.startTime = document.timeline.currentTime;
  }
  // Canceling a WAAPI animation rejects its `finished` promise with AbortError.
  void animation.finished?.catch(() => {});
  const active: ActiveSheetAnimation = { animation, fromY: spec.fromY };
  refs.animationRef.current = active;
  const clearIfCurrent = () => {
    if (refs.animationRef.current !== active) {
      return;
    }
    refs.animationRef.current = null;
    sheet.removeAttribute("data-animating");
    refs.stateRef.current = finishSheetMotion(refs.stateRef.current);
    if (!refs.latestPropsRef.current.drawerOpen) {
      disconnectObservers(refs.cleanupObserversRef);
    }
  };
  animation.onfinish = clearIfCurrent;
  animation.oncancel = clearIfCurrent;
}

function syncSheetMotion(
  sheet: HTMLElement,
  pane: HTMLElement,
  refs: SheetMotionRefs,
): void {
  const current = refs.latestPropsRef.current;
  const layoutTop = sheet.offsetTop;

  if (typeof sheet.animate !== "function" || prefersReducedMotion()) {
    stopAnimation(refs.animationRef, sheet);
    disconnectObservers(refs.cleanupObserversRef);
    refs.stateRef.current = settleWithoutAnimation(current, layoutTop);
    return;
  }

  // Read the live composited offset BEFORE cancelling any active animation.
  const activeAnimation = refs.animationRef.current;
  const currentTranslateY = readActiveTranslateY(sheet, activeAnimation);

  const plan = planSheetMotion(refs.stateRef.current, {
    currentTranslateY,
    dragOffset: current.dragOffset,
    dragging: current.dragging,
    drawerOpen: current.drawerOpen,
    layoutTop,
    paneHeight: pane.clientHeight,
    raised: current.raised,
    sheetHeight: sheet.offsetHeight,
  });

  refs.stateRef.current = plan.nextState;
  if (plan.cancelActiveAnimation) {
    stopAnimation(refs.animationRef, sheet);
  }
  if (plan.animation) {
    runSheetAnimation(sheet, plan.animation, activeAnimation !== null, refs);
  }

  if (current.drawerOpen || refs.animationRef.current !== null) {
    ensureLayoutObservers(pane, sheet, refs.cleanupObserversRef, () =>
      syncSheetMotion(sheet, pane, refs),
    );
  } else {
    disconnectObservers(refs.cleanupObserversRef);
  }
}

/**
 * Drives the bottom launcher sheet's open, close, drag-release, and
 * keyboard-raise motion on the GPU compositor using FLIP `translateY`
 * animations. Retargeting mid-flight layout shifts (such as Android's software
 * keyboard resizing the viewport or changing the sheet's bottom inset during
 * the slide) eliminates single-frame jumps and double-step snaps.
 */
export function useSheetMotion({
  dragOffset,
  dragging,
  drawerOpen,
  keyboardAvailable,
  keyboardInset,
  matchCount,
  raised,
  searchQuery,
  sheetRef,
}: {
  dragOffset: number;
  dragging: boolean;
  drawerOpen: boolean;
  keyboardAvailable: number | null;
  keyboardInset: number | null;
  matchCount: number;
  raised: boolean;
  searchQuery: string;
  sheetRef: RefObject<HTMLElement | null>;
}): void {
  const stateRef = useRef<SheetMotionState>(INITIAL_SHEET_MOTION_STATE);
  const animationRef = useRef<ActiveSheetAnimation | null>(null);
  const cleanupObserversRef = useRef<(() => void) | null>(null);
  const latestPropsRef = useRef<SheetMotionProps>({
    dragOffset,
    dragging,
    drawerOpen,
    raised,
  });
  latestPropsRef.current = { dragOffset, dragging, drawerOpen, raised };

  useLayoutEffect(() => {
    const sheet = sheetRef.current;
    const pane = sheet?.parentElement ?? null;
    if (!sheet || !pane) {
      return;
    }
    syncSheetMotion(sheet, pane, {
      animationRef,
      cleanupObserversRef,
      latestPropsRef,
      stateRef,
    });
  }, [
    dragOffset,
    dragging,
    drawerOpen,
    keyboardAvailable,
    keyboardInset,
    matchCount,
    raised,
    searchQuery,
    sheetRef,
  ]);

  useEffect(
    () => () => {
      disconnectObservers(cleanupObserversRef);
      stopAnimation(animationRef, sheetRef.current);
      stateRef.current = INITIAL_SHEET_MOTION_STATE;
    },
    [sheetRef],
  );
}
