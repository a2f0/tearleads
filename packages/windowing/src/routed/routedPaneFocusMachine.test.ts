import { expect, test } from "bun:test";
import {
  INITIAL_ROUTED_PANE_PENDING_FOCUS,
  resolvePendingFocusAction,
  transitionRoutedPanePendingFocus,
} from "./routedPaneFocusMachine";

test("routedPaneFocusMachine transitions rail switches, history steps, and token-scoped expirations cleanly", () => {
  const idle = INITIAL_ROUTED_PANE_PENDING_FOCUS;
  expect(resolvePendingFocusAction(idle, "explorer")).toBe("none");

  const railSwitch = transitionRoutedPanePendingFocus(idle, {
    appId: "contacts",
    token: 1,
    type: "rail-navigate",
  });
  expect(resolvePendingFocusAction(railSwitch, "explorer")).toBe("none");
  expect(resolvePendingFocusAction(railSwitch, "contacts")).toBe("rail-switch");

  // Stale expiration token does not clear a newer pending transition.
  const historyStep = transitionRoutedPanePendingFocus(railSwitch, {
    token: 2,
    type: "history-navigate",
  });
  expect(resolvePendingFocusAction(historyStep, "explorer")).toBe(
    "history-step",
  );
  expect(
    transitionRoutedPanePendingFocus(historyStep, {
      token: 1,
      type: "expired",
    }),
  ).toEqual(historyStep);
  expect(
    transitionRoutedPanePendingFocus(historyStep, {
      token: 2,
      type: "expired",
    }),
  ).toEqual(idle);
  expect(
    transitionRoutedPanePendingFocus(historyStep, { type: "route-settled" }),
  ).toEqual(idle);
  expect(
    transitionRoutedPanePendingFocus(railSwitch, { type: "reset" }),
  ).toEqual(idle);
});
