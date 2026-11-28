import { expect, test } from "bun:test";
import {
  IDLE_CANCEL_SUBSCRIPTION,
  transitionCancelSubscription,
} from "./cancelSubscriptionMachine";

test("follows idle -> confirming -> cancelling -> scheduled", () => {
  const confirming = transitionCancelSubscription(IDLE_CANCEL_SUBSCRIPTION, {
    type: "ask",
  });
  expect(confirming).toEqual({ error: null, status: "confirming" });

  const cancelling = transitionCancelSubscription(confirming, {
    type: "confirm",
  });
  expect(cancelling).toEqual({ status: "cancelling" });

  const scheduled = transitionCancelSubscription(cancelling, {
    cancelAt: 1893456000,
    type: "scheduled",
  });
  expect(scheduled).toEqual({ cancelAt: 1893456000, status: "scheduled" });
});

test("ignores duplicate confirm, ask, and dismiss while cancelling or scheduled", () => {
  const cancelling = transitionCancelSubscription(
    transitionCancelSubscription(IDLE_CANCEL_SUBSCRIPTION, { type: "ask" }),
    { type: "confirm" },
  );
  expect(transitionCancelSubscription(cancelling, { type: "confirm" })).toBe(
    cancelling,
  );
  expect(transitionCancelSubscription(cancelling, { type: "dismiss" })).toBe(
    cancelling,
  );
  expect(transitionCancelSubscription(cancelling, { type: "ask" })).toBe(
    cancelling,
  );

  const scheduled = transitionCancelSubscription(cancelling, {
    cancelAt: null,
    type: "scheduled",
  });
  expect(transitionCancelSubscription(scheduled, { type: "ask" })).toBe(
    scheduled,
  );
  expect(transitionCancelSubscription(scheduled, { type: "dismiss" })).toBe(
    scheduled,
  );
  expect(transitionCancelSubscription(scheduled, { type: "confirm" })).toBe(
    scheduled,
  );
});

test("returns to confirming with error on failure and clears on retry or reset", () => {
  const cancelling = transitionCancelSubscription(
    transitionCancelSubscription(IDLE_CANCEL_SUBSCRIPTION, { type: "ask" }),
    { type: "confirm" },
  );
  const failed = transitionCancelSubscription(cancelling, {
    error: "Cancel failed",
    type: "failed",
  });
  expect(failed).toEqual({ error: "Cancel failed", status: "confirming" });
  expect(transitionCancelSubscription(failed, { type: "dismiss" })).toBe(
    IDLE_CANCEL_SUBSCRIPTION,
  );
  expect(transitionCancelSubscription(failed, { type: "reset" })).toBe(
    IDLE_CANCEL_SUBSCRIPTION,
  );
});
