import { expect, test } from "bun:test";
import { createPendingUpdateRecord } from "../../../../test/helpers/data/documentFixtures";
import {
  hasDeferredPendingUpdatesAfterSubmit,
  recoverablePendingUpdates,
} from "./syncPlanRequestBounds";

test("conflict recovery retains only the queued updates a request submitted", () => {
  const submitted = createPendingUpdateRecord({
    id: "550e8400-e29b-41d4-a716-446655440001",
  });
  const deferred = createPendingUpdateRecord({
    id: "550e8400-e29b-41d4-a716-446655440002",
  });

  expect(
    recoverablePendingUpdates([submitted, deferred], {
      plan: {
        request: { outgoingUpdates: [{ id: submitted.id }] },
      },
    } as never),
  ).toEqual([submitted]);
});

test("durable progress re-arms remaining pending edits", () => {
  expect(
    hasDeferredPendingUpdatesAfterSubmit({
      exhaustedPendingUpdateCount: 0,
      pendingUpdateIds: ["settled-edit", "deferred-edit"],
      rekeyedPendingUpdateIds: [],
      settledPendingUpdateIds: ["settled-edit"],
    }),
  ).toBe(true);
});

test("mixed recovery stops rescheduling when any pending row is exhausted", () => {
  expect(
    hasDeferredPendingUpdatesAfterSubmit({
      exhaustedPendingUpdateCount: 1,
      pendingUpdateIds: ["exhausted", "rekeyed"],
      rekeyedPendingUpdateIds: ["replacement"],
      settledPendingUpdateIds: [],
    }),
  ).toBe(false);
});
