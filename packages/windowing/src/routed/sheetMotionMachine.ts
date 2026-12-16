/**
 * Motion state for the routed launcher bottom sheet.
 *
 * The sheet's resting geometry comes from CSS (`inset-block-end` and `height`
 * when raised above a software keyboard, or `max-height` at the pane's bottom
 * edge). Those layout changes happen mid-flight when a phone's software
 * keyboard opens or closes, which causes a plain CSS `transform` transition to
 * teleport. Tracking the sheet's last untransformed layout top (`offsetTop`)
 * lets `useSheetMotion` invert any mid-flight shift into a continuous
 * GPU-composited `translateY` animation.
 */
export type SheetMotionState =
  | { readonly status: "closed" }
  | {
      readonly layoutTop: number;
      readonly raised: boolean;
      readonly status: "opening";
    }
  | {
      readonly layoutTop: number;
      readonly raised: boolean;
      readonly status: "open";
    }
  | {
      readonly endY: number;
      readonly layoutTop: number;
      readonly status: "closing";
    }
  | {
      readonly dragOffset: number;
      readonly layoutTop: number;
      readonly raised: boolean;
      readonly status: "dragging";
    };

export interface SheetMotionSnapshot {
  readonly currentTranslateY: number;
  readonly dragOffset: number;
  readonly dragging: boolean;
  readonly drawerOpen: boolean;
  readonly layoutTop: number;
  readonly paneHeight: number;
  readonly raised: boolean;
  readonly sheetHeight: number;
}

export interface SheetMotionAnimation {
  readonly fromY: number;
  readonly kind: "open" | "close";
  readonly toY: number;
}

export interface SheetMotionPlan {
  readonly animation: SheetMotionAnimation | null;
  readonly cancelActiveAnimation: boolean;
  readonly nextState: SheetMotionState;
}

export const INITIAL_SHEET_MOTION_STATE: SheetMotionState = {
  status: "closed",
};

const LAYOUT_SHIFT_EPSILON_PX = 1;

function hasLayoutShift(previousTop: number, nextTop: number): boolean {
  return Math.abs(previousTop - nextTop) >= LAYOUT_SHIFT_EPSILON_PX;
}

function buildOpenAnimationPlan(
  prevVisualTop: number,
  layoutTop: number,
  raised: boolean,
  cancelActiveAnimation: boolean,
): SheetMotionPlan {
  const fromY = prevVisualTop - layoutTop;
  if (Math.abs(fromY) < LAYOUT_SHIFT_EPSILON_PX) {
    return {
      animation: null,
      cancelActiveAnimation,
      nextState: { layoutTop, raised, status: "open" },
    };
  }
  return {
    animation: {
      fromY,
      kind: "open",
      toY: 0,
    },
    cancelActiveAnimation,
    nextState: { layoutTop, raised, status: "opening" },
  };
}

function buildCloseAnimationPlan(
  prevVisualTop: number,
  snapshot: SheetMotionSnapshot,
  cancelActiveAnimation: boolean,
): SheetMotionPlan {
  const { layoutTop, paneHeight, sheetHeight } = snapshot;
  const endY = Math.max(sheetHeight, paneHeight - layoutTop);
  const fromY = prevVisualTop - layoutTop;
  if (endY - fromY < LAYOUT_SHIFT_EPSILON_PX) {
    return {
      animation: null,
      cancelActiveAnimation,
      nextState: { status: "closed" },
    };
  }
  return {
    animation: {
      fromY,
      kind: "close",
      toY: endY,
    },
    cancelActiveAnimation,
    nextState: { endY, layoutTop, status: "closing" },
  };
}

function planOpenSheetMotion(
  previous: SheetMotionState,
  snapshot: SheetMotionSnapshot,
): SheetMotionPlan {
  const { currentTranslateY, layoutTop, paneHeight, raised } = snapshot;

  if (previous.status === "closed" || previous.status === "closing") {
    const prevVisualTop =
      previous.status === "closed"
        ? paneHeight
        : previous.layoutTop + currentTranslateY;
    return buildOpenAnimationPlan(
      prevVisualTop,
      layoutTop,
      raised,
      previous.status === "closing",
    );
  }

  if (previous.status === "dragging") {
    return buildOpenAnimationPlan(
      previous.layoutTop + previous.dragOffset,
      layoutTop,
      raised,
      false,
    );
  }

  if (!hasLayoutShift(previous.layoutTop, layoutTop)) {
    return {
      animation: null,
      cancelActiveAnimation: false,
      nextState: { layoutTop, raised, status: previous.status },
    };
  }

  // Retarget an in-flight open animation (keyboard opened mid-slide) or glide
  // up when the keyboard first raises a resting open sheet; lowering and
  // steady-state viewport resizes settle immediately without lag.
  const shouldAnimateShift =
    previous.status === "opening" || (!previous.raised && raised);
  if (!shouldAnimateShift) {
    return {
      animation: null,
      cancelActiveAnimation: false,
      nextState: { layoutTop, raised, status: "open" },
    };
  }

  return buildOpenAnimationPlan(
    previous.layoutTop + currentTranslateY,
    layoutTop,
    raised,
    previous.status === "opening",
  );
}

function planCloseSheetMotion(
  previous: SheetMotionState,
  snapshot: SheetMotionSnapshot,
): SheetMotionPlan {
  if (previous.status === "closed") {
    return {
      animation: null,
      cancelActiveAnimation: false,
      nextState: previous,
    };
  }

  if (previous.status === "closing") {
    const nextEndY = Math.max(
      snapshot.sheetHeight,
      snapshot.paneHeight - snapshot.layoutTop,
    );
    if (
      !hasLayoutShift(previous.layoutTop, snapshot.layoutTop) &&
      !hasLayoutShift(previous.endY, nextEndY)
    ) {
      return {
        animation: null,
        cancelActiveAnimation: false,
        nextState: previous,
      };
    }
    return buildCloseAnimationPlan(
      previous.layoutTop + snapshot.currentTranslateY,
      snapshot,
      true,
    );
  }

  const prevVisualTop =
    previous.status === "dragging"
      ? previous.layoutTop + previous.dragOffset
      : previous.layoutTop + snapshot.currentTranslateY;
  return buildCloseAnimationPlan(
    prevVisualTop,
    snapshot,
    previous.status === "opening",
  );
}

/**
 * Transitions the sheet motion machine when a WAAPI animation finishes on its
 * own (not cancelled by a newer render or drag).
 */
export function finishSheetMotion(state: SheetMotionState): SheetMotionState {
  if (state.status === "opening") {
    return {
      layoutTop: state.layoutTop,
      raised: state.raised,
      status: "open",
    };
  }
  if (state.status === "closing") {
    return { status: "closed" };
  }
  return state;
}

/**
 * Transitions the sheet motion machine directly to a resting state when
 * animations are disabled (e.g. `prefers-reduced-motion: reduce` or missing
 * Web Animations support).
 */
export function settleSheetMotion(
  snapshot: Pick<
    SheetMotionSnapshot,
    "dragOffset" | "dragging" | "drawerOpen" | "layoutTop" | "raised"
  >,
): SheetMotionState {
  if (snapshot.dragging) {
    return {
      dragOffset: snapshot.dragOffset,
      layoutTop: snapshot.layoutTop,
      raised: snapshot.raised,
      status: "dragging",
    };
  }
  return snapshot.drawerOpen
    ? { layoutTop: snapshot.layoutTop, raised: snapshot.raised, status: "open" }
    : { status: "closed" };
}

/**
 * Computes the next motion state and, when motion should animate, the FLIP
 * `translateY` endpoints that keep the sheet's visual top continuous across
 * open, close, drag release, and mid-flight keyboard/viewport shifts.
 */
export function planSheetMotion(
  previous: SheetMotionState,
  snapshot: SheetMotionSnapshot,
): SheetMotionPlan {
  if (snapshot.dragging) {
    return {
      animation: null,
      cancelActiveAnimation:
        previous.status === "opening" || previous.status === "closing",
      nextState: {
        dragOffset: snapshot.dragOffset,
        layoutTop: snapshot.layoutTop,
        raised: snapshot.raised,
        status: "dragging",
      },
    };
  }

  return snapshot.drawerOpen
    ? planOpenSheetMotion(previous, snapshot)
    : planCloseSheetMotion(previous, snapshot);
}
