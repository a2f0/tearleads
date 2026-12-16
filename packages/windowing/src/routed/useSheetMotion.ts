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

interface SheetMotionRefs {
  readonly animationRef: RefObject<Animation | null>;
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

function readTranslateY(element: HTMLElement): number {
  const transform = getComputedStyle(element).transform;
  if (!transform || transform === "none") {
    return 0;
  }
  if (typeof DOMMatrixReadOnly === "function") {
    const matrix = new DOMMatrixReadOnly(transform);
    return Number.isFinite(matrix.m42) ? matrix.m42 : 0;
  }
  const match = /^matrix\([^,]+,[^,]+,[^,]+,[^,]+,[^,]+,\s*([^)]+)\)$/u.exec(
    transform,
  );
  const parsed = match ? Number.parseFloat(match[1] ?? "0") : 0;
  return Number.isFinite(parsed) ? parsed : 0;
}

function stopAnimation(
  animationRef: RefObject<Animation | null>,
  sheet: HTMLElement | null,
): void {
  const active = animationRef.current;
  if (active) {
    animationRef.current = null;
    active.onfinish = null;
    active.oncancel = null;
    active.cancel();
  }
  sheet?.removeAttribute("data-animating");
}

function disconnectObservers(
  cleanupObserversRef: RefObject<(() => void) | null>,
): void {
  cleanupObserversRef.current?.();
  cleanupObserversRef.current = null;
}

function ensurePaneObservers(
  pane: HTMLElement,
  cleanupObserversRef: RefObject<(() => void) | null>,
  onResize: () => void,
): void {
  if (cleanupObserversRef.current !== null) {
    return;
  }
  const observer =
    typeof ResizeObserver === "function" ? new ResizeObserver(onResize) : null;
  observer?.observe(pane);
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
  refs.animationRef.current = animation;
  const clearIfCurrent = () => {
    if (refs.animationRef.current !== animation) {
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
  const hadActiveAnimation = refs.animationRef.current !== null;
  const currentTranslateY = hadActiveAnimation ? readTranslateY(sheet) : 0;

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
    runSheetAnimation(sheet, plan.animation, hadActiveAnimation, refs);
  }

  if (current.drawerOpen || refs.animationRef.current !== null) {
    ensurePaneObservers(pane, refs.cleanupObserversRef, () =>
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
  raised,
  sheetRef,
}: {
  dragOffset: number;
  dragging: boolean;
  drawerOpen: boolean;
  keyboardAvailable: number | null;
  keyboardInset: number | null;
  raised: boolean;
  sheetRef: RefObject<HTMLElement | null>;
}): void {
  const stateRef = useRef<SheetMotionState>(INITIAL_SHEET_MOTION_STATE);
  const animationRef = useRef<Animation | null>(null);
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
    raised,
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
