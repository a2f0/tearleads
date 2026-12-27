import { describe, expect, test } from "bun:test";
import {
  INITIAL_OCCURRENCE_OVERRIDE_STATE,
  transitionOccurrenceOverrideLifecycle,
} from "./calendarOccurrenceOverrideMachine";

describe("calendarOccurrenceOverrideMachine", () => {
  test("transitions across none -> saving -> dangling -> cleaning -> saving -> none and ignores invalid or stale events", () => {
    const saving1 = transitionOccurrenceOverrideLifecycle(
      INITIAL_OCCURRENCE_OVERRIDE_STATE,
      { opId: 1, type: "begin-save" },
    );
    expect(saving1).toEqual({ opId: 1, rowId: null, status: "saving" });

    // Stale opId completions and cleanup events while saving are ignored.
    expect(
      transitionOccurrenceOverrideLifecycle(saving1, {
        opId: 99,
        type: "save-succeeded",
      }),
    ).toBe(saving1);
    expect(
      transitionOccurrenceOverrideLifecycle(saving1, {
        opId: 99,
        rowId: "ovr-x",
        type: "save-failed",
      }),
    ).toBe(saving1);
    expect(
      transitionOccurrenceOverrideLifecycle(saving1, { type: "begin-cleanup" }),
    ).toBe(saving1);
    expect(
      transitionOccurrenceOverrideLifecycle(saving1, {
        opId: 2,
        type: "begin-save",
      }),
    ).toBe(saving1);

    // Failure without a created row returns cleanly to none.
    expect(
      transitionOccurrenceOverrideLifecycle(saving1, {
        opId: 1,
        rowId: null,
        type: "save-failed",
      }),
    ).toEqual(INITIAL_OCCURRENCE_OVERRIDE_STATE);

    // Failure with a created row moves to dangling(rowId).
    const dangling = transitionOccurrenceOverrideLifecycle(saving1, {
      opId: 1,
      rowId: "ovr-1",
      type: "save-failed",
    });
    expect(dangling).toEqual({ rowId: "ovr-1", status: "dangling" });

    // Cleanup events outside cleaning are no-ops.
    expect(
      transitionOccurrenceOverrideLifecycle(dangling, {
        type: "cleanup-succeeded",
      }),
    ).toBe(dangling);
    expect(
      transitionOccurrenceOverrideLifecycle(dangling, {
        type: "cleanup-failed",
      }),
    ).toBe(dangling);

    // Starting cleanup enters cleaning; begin-save while cleaning is ignored.
    const cleaning = transitionOccurrenceOverrideLifecycle(dangling, {
      type: "begin-cleanup",
    });
    expect(cleaning).toEqual({ rowId: "ovr-1", status: "cleaning" });
    expect(
      transitionOccurrenceOverrideLifecycle(cleaning, {
        opId: 2,
        type: "begin-save",
      }),
    ).toBe(cleaning);

    // Failed cleanup restores dangling(rowId); succeeded cleanup returns to none.
    const stillDangling = transitionOccurrenceOverrideLifecycle(cleaning, {
      type: "cleanup-failed",
    });
    expect(stillDangling).toEqual({ rowId: "ovr-1", status: "dangling" });
    expect(
      transitionOccurrenceOverrideLifecycle(cleaning, {
        type: "cleanup-succeeded",
      }),
    ).toEqual(INITIAL_OCCURRENCE_OVERRIDE_STATE);

    // Retrying from dangling carries rowId into saving and clears on success.
    const saving2 = transitionOccurrenceOverrideLifecycle(stillDangling, {
      opId: 2,
      type: "begin-save",
    });
    expect(saving2).toEqual({ opId: 2, rowId: "ovr-1", status: "saving" });
    expect(
      transitionOccurrenceOverrideLifecycle(saving2, {
        opId: 2,
        type: "save-succeeded",
      }),
    ).toEqual(INITIAL_OCCURRENCE_OVERRIDE_STATE);
  });
});
