import { describe, expect, test } from "bun:test";
import {
  getDisplayedBundledIcon,
  INITIAL_BUNDLED_ICON_PICKER_STATE,
  transitionBundledIconPicker,
} from "./bundledIconPickerMachine";

describe("bundledIconPickerMachine", () => {
  test("tracks optimistic save, holds the settled icon until prop catches up, then returns to idle", () => {
    const saving = transitionBundledIconPicker(
      INITIAL_BUNDLED_ICON_PICKER_STATE,
      {
        baseSelectedIcon: null,
        requestId: 1,
        icon: "phosphor:rocket-launch",
        type: "start",
      },
    );
    expect(saving).toEqual({
      baseSelectedIcon: null,
      pendingIcon: "phosphor:rocket-launch",
      requestId: 1,
      status: "saving",
    });
    expect(getDisplayedBundledIcon(saving, null)).toBe(
      "phosphor:rocket-launch",
    );

    const settled = transitionBundledIconPicker(saving, {
      currentSelectedIcon: null,
      requestId: 1,
      type: "succeed",
    });
    expect(settled).toEqual({
      baseSelectedIcon: null,
      settledIcon: "phosphor:rocket-launch",
      status: "settled",
    });
    expect(getDisplayedBundledIcon(settled, null)).toBe(
      "phosphor:rocket-launch",
    );

    // Unchanged prop value keeps settled state until prop catches up.
    expect(
      transitionBundledIconPicker(settled, {
        selectedIcon: null,
        type: "sync-prop",
      }),
    ).toBe(settled);

    // Matching prop clears settled state so remote changes flow through again.
    const idle = transitionBundledIconPicker(settled, {
      selectedIcon: "phosphor:rocket-launch",
      type: "sync-prop",
    });
    expect(idle).toEqual(INITIAL_BUNDLED_ICON_PICKER_STATE);
    expect(getDisplayedBundledIcon(idle, "phosphor:star")).toBe(
      "phosphor:star",
    );
  });

  test("returns directly to idle if parent prop already updated before succeed", () => {
    const saving = transitionBundledIconPicker(
      INITIAL_BUNDLED_ICON_PICKER_STATE,
      {
        baseSelectedIcon: null,
        requestId: 1,
        icon: "phosphor:rocket-launch",
        type: "start",
      },
    );
    const afterSucceed = transitionBundledIconPicker(saving, {
      currentSelectedIcon: "phosphor:rocket-launch",
      requestId: 1,
      type: "succeed",
    });
    expect(afterSucceed).toEqual(INITIAL_BUNDLED_ICON_PICKER_STATE);
    expect(getDisplayedBundledIcon(afterSucceed, "phosphor:star")).toBe(
      "phosphor:star",
    );
  });

  test("ignores stale request completions and reverts on failure", () => {
    const first = transitionBundledIconPicker(
      INITIAL_BUNDLED_ICON_PICKER_STATE,
      {
        baseSelectedIcon: null,
        requestId: 1,
        icon: "phosphor:star",
        type: "start",
      },
    );
    const second = transitionBundledIconPicker(first, {
      baseSelectedIcon: null,
      requestId: 2,
      icon: "phosphor:heart",
      type: "start",
    });

    // Stale completion from request 1 is ignored.
    expect(
      transitionBundledIconPicker(second, {
        currentSelectedIcon: null,
        requestId: 1,
        type: "succeed",
      }),
    ).toBe(second);
    expect(
      transitionBundledIconPicker(second, {
        message: "Stale error",
        requestId: 1,
        type: "fail",
      }),
    ).toBe(second);

    // Failure of request 2 surfaces the error and reverts to the stored slug.
    const failed = transitionBundledIconPicker(second, {
      message: "Save failed.",
      requestId: 2,
      type: "fail",
    });
    expect(failed).toEqual({ message: "Save failed.", status: "error" });
    expect(getDisplayedBundledIcon(failed, null)).toBe(null);
  });

  test("reset clears in-flight and error states on subject change", () => {
    const saving = transitionBundledIconPicker(
      INITIAL_BUNDLED_ICON_PICKER_STATE,
      {
        baseSelectedIcon: null,
        requestId: 5,
        icon: "phosphor:star",
        type: "start",
      },
    );
    const reset = transitionBundledIconPicker(saving, { type: "reset" });
    expect(reset).toEqual(INITIAL_BUNDLED_ICON_PICKER_STATE);
    expect(
      transitionBundledIconPicker(reset, {
        currentSelectedIcon: null,
        requestId: 5,
        type: "succeed",
      }),
    ).toBe(reset);
  });
});
