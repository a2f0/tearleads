import { expect, test } from "bun:test";
import {
  finishSheetMotion,
  INITIAL_SHEET_MOTION_STATE,
  planSheetMotion,
  type SheetMotionSnapshot,
  type SheetMotionState,
  settleSheetMotion,
} from "./sheetMotionMachine";

function makeSnapshot(
  overrides: Partial<SheetMotionSnapshot> = {},
): SheetMotionSnapshot {
  return {
    currentTranslateY: 0,
    dragOffset: 0,
    dragging: false,
    drawerOpen: true,
    layoutTop: 236,
    paneHeight: 844,
    raised: false,
    sheetHeight: 608,
    ...overrides,
  };
}

test("opening from closed slides smoothly from the pane bottom and finishes open", () => {
  const openPlan = planSheetMotion(INITIAL_SHEET_MOTION_STATE, makeSnapshot());

  expect(openPlan.cancelActiveAnimation).toBe(false);
  expect(openPlan.nextState).toEqual({
    layoutTop: 236,
    raised: false,
    status: "opening",
  });
  expect(openPlan.animation).toEqual({
    fromY: 608,
    kind: "open",
    toY: 0,
  });
  expect(finishSheetMotion(openPlan.nextState)).toEqual({
    layoutTop: 236,
    raised: false,
    status: "open",
  });
});

test("retargets an in-flight open animation without jumping when the keyboard raises the sheet", () => {
  const opening: SheetMotionState = {
    layoutTop: 236,
    raised: false,
    status: "opening",
  };
  // Sheet is visually at 236 + 557 = 793px when the keyboard shifts layoutTop to 16px.
  const retarget = planSheetMotion(
    opening,
    makeSnapshot({
      currentTranslateY: 557,
      layoutTop: 16,
      raised: true,
      sheetHeight: 482,
    }),
  );

  expect(retarget.cancelActiveAnimation).toBe(true);
  expect(retarget.nextState).toEqual({
    layoutTop: 16,
    raised: true,
    status: "opening",
  });
  // Visual start top: 16 + 777 = 793px (0px jump).
  expect(retarget.animation).toEqual({
    fromY: 777,
    kind: "open",
    toY: 0,
  });
});

test("leaves an open raised sheet untouched when pane resizes behind the keyboard with unchanged top", () => {
  const openRaised: SheetMotionState = {
    layoutTop: 68,
    raised: true,
    status: "open",
  };
  const settled = planSheetMotion(
    openRaised,
    makeSnapshot({
      layoutTop: 68,
      paneHeight: 616,
      raised: true,
      sheetHeight: 548,
    }),
  );

  expect(settled.animation).toBeNull();
  expect(settled.cancelActiveAnimation).toBe(false);
  expect(settled.nextState).toEqual(openRaised);
});

test("animates raising a resting open sheet for the keyboard, but lowers immediately", () => {
  const raisePlan = planSheetMotion(
    { layoutTop: 236, raised: false, status: "open" },
    makeSnapshot({ layoutTop: 16, raised: true, sheetHeight: 516 }),
  );
  expect(raisePlan.animation).toEqual({
    fromY: 220,
    kind: "open",
    toY: 0,
  });

  const lowerPlan = planSheetMotion(
    { layoutTop: 16, raised: true, status: "open" },
    makeSnapshot(),
  );
  expect(lowerPlan.animation).toBeNull();
  expect(lowerPlan.nextState).toEqual({
    layoutTop: 236,
    raised: false,
    status: "open",
  });
});

test("closing from a keyboard-raised sheet preserves visual top and retargets if the pane expands", () => {
  const closePlan = planSheetMotion(
    { layoutTop: 68, raised: true, status: "open" },
    makeSnapshot({
      drawerOpen: false,
      layoutTop: 172,
      paneHeight: 616,
      sheetHeight: 444,
    }),
  );
  // Visual start top: 172 + (-104) = 68px (0px jump), sliding down to 172 + 444 = 616px.
  expect(closePlan.animation).toEqual({
    fromY: -104,
    kind: "close",
    toY: 444,
  });
  expect(closePlan.nextState).toEqual({
    endY: 444,
    layoutTop: 172,
    status: "closing",
  });

  // Mid-close, the WebView expands back from 616px to 952px (layoutTop: 172 -> 267).
  // Visual top was 172 + (-92) = 80px.
  const retargetClose = planSheetMotion(
    closePlan.nextState,
    makeSnapshot({
      currentTranslateY: -92,
      drawerOpen: false,
      layoutTop: 267,
      paneHeight: 952,
      sheetHeight: 685,
    }),
  );
  // Visual top stays 267 + (-187) = 80px, sliding smoothly off the 952px bottom.
  expect(retargetClose.cancelActiveAnimation).toBe(true);
  expect(retargetClose.animation).toEqual({
    fromY: -187,
    kind: "close",
    toY: 685,
  });
  expect(finishSheetMotion(retargetClose.nextState)).toEqual({
    status: "closed",
  });
});

test("retargets a close animation when pane height grows with unchanged layoutTop", () => {
  const retarget = planSheetMotion(
    { endY: 300, layoutTop: 300, status: "closing" },
    makeSnapshot({
      currentTranslateY: 80,
      drawerOpen: false,
      layoutTop: 300,
      paneHeight: 900,
      sheetHeight: 600,
    }),
  );

  expect(retarget.cancelActiveAnimation).toBe(true);
  expect(retarget.animation).toEqual({
    fromY: 80,
    kind: "close",
    toY: 600,
  });
  expect(retarget.nextState).toEqual({
    endY: 600,
    layoutTop: 300,
    status: "closing",
  });
});

test("dragging cancels active motion and releases smoothly back to open or closed", () => {
  const dragStart = planSheetMotion(
    { layoutTop: 236, raised: false, status: "opening" },
    makeSnapshot({ currentTranslateY: 40, dragging: true }),
  );
  expect(dragStart.cancelActiveAnimation).toBe(true);
  expect(dragStart.animation).toBeNull();
  expect(dragStart.nextState).toEqual({
    dragOffset: 0,
    layoutTop: 236,
    raised: false,
    status: "dragging",
  });

  const snapBack = planSheetMotion(
    { dragOffset: 45, layoutTop: 236, raised: false, status: "dragging" },
    makeSnapshot(),
  );
  expect(snapBack.animation).toEqual({
    fromY: 45,
    kind: "open",
    toY: 0,
  });

  const dismissDrag = planSheetMotion(
    { dragOffset: 110, layoutTop: 68, raised: true, status: "dragging" },
    makeSnapshot({
      drawerOpen: false,
      layoutTop: 172,
      paneHeight: 616,
      sheetHeight: 444,
    }),
  );
  // Visual top at release was 68 + 110 = 178px -> 172 + 6 = 178px.
  expect(dismissDrag.animation).toEqual({
    fromY: 6,
    kind: "close",
    toY: 444,
  });
});

test("interrupting a close animation re-opens from the current visual position", () => {
  const reopen = planSheetMotion(
    { endY: 608, layoutTop: 236, status: "closing" },
    makeSnapshot({ currentTranslateY: 180 }),
  );
  expect(reopen.cancelActiveAnimation).toBe(true);
  expect(reopen.animation).toEqual({
    fromY: 180,
    kind: "open",
    toY: 0,
  });
});

test("settleSheetMotion maps directly to resting dragging, open, or closed state", () => {
  expect(
    settleSheetMotion({
      dragOffset: 32,
      dragging: true,
      drawerOpen: true,
      layoutTop: 236,
      raised: false,
    }),
  ).toEqual({
    dragOffset: 32,
    layoutTop: 236,
    raised: false,
    status: "dragging",
  });
  expect(
    settleSheetMotion({
      dragOffset: 0,
      dragging: false,
      drawerOpen: true,
      layoutTop: 68,
      raised: true,
    }),
  ).toEqual({
    layoutTop: 68,
    raised: true,
    status: "open",
  });
  expect(
    settleSheetMotion({
      dragOffset: 0,
      dragging: false,
      drawerOpen: false,
      layoutTop: 236,
      raised: false,
    }),
  ).toEqual({ status: "closed" });
});
