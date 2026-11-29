import { describe, expect, test } from "bun:test";
import {
  getDisplayedBundledIconSlug,
  INITIAL_BUNDLED_ICON_PICKER_STATE,
  transitionBundledIconPicker,
} from "./bundledIconPickerMachine";

describe("bundledIconPickerMachine", () => {
  test("tracks optimistic save, holds settled slug until prop catches up, then returns to idle", () => {
    const saving = transitionBundledIconPicker(
      INITIAL_BUNDLED_ICON_PICKER_STATE,
      {
        baseSelectedSlug: "folder",
        requestId: 1,
        slug: "rocket-launch",
        type: "start",
      },
    );
    expect(saving).toEqual({
      baseSelectedSlug: "folder",
      pendingSlug: "rocket-launch",
      requestId: 1,
      status: "saving",
    });
    expect(getDisplayedBundledIconSlug(saving, "folder")).toBe("rocket-launch");

    const settled = transitionBundledIconPicker(saving, {
      currentSelectedSlug: "folder",
      requestId: 1,
      type: "succeed",
    });
    expect(settled).toEqual({
      baseSelectedSlug: "folder",
      settledSlug: "rocket-launch",
      status: "settled",
    });
    expect(getDisplayedBundledIconSlug(settled, "folder")).toBe(
      "rocket-launch",
    );

    // Unchanged prop value keeps settled state until prop catches up.
    expect(
      transitionBundledIconPicker(settled, {
        selectedSlug: "folder",
        type: "sync-prop",
      }),
    ).toBe(settled);

    // Matching prop clears settled state so remote changes flow through again.
    const idle = transitionBundledIconPicker(settled, {
      selectedSlug: "rocket-launch",
      type: "sync-prop",
    });
    expect(idle).toEqual(INITIAL_BUNDLED_ICON_PICKER_STATE);
    expect(getDisplayedBundledIconSlug(idle, "star")).toBe("star");
  });

  test("returns directly to idle if parent prop already updated before succeed", () => {
    const saving = transitionBundledIconPicker(
      INITIAL_BUNDLED_ICON_PICKER_STATE,
      {
        baseSelectedSlug: "folder",
        requestId: 1,
        slug: "rocket-launch",
        type: "start",
      },
    );
    const afterSucceed = transitionBundledIconPicker(saving, {
      currentSelectedSlug: "rocket-launch",
      requestId: 1,
      type: "succeed",
    });
    expect(afterSucceed).toEqual(INITIAL_BUNDLED_ICON_PICKER_STATE);
    expect(getDisplayedBundledIconSlug(afterSucceed, "star")).toBe("star");
  });

  test("ignores stale request completions and reverts on failure", () => {
    const first = transitionBundledIconPicker(
      INITIAL_BUNDLED_ICON_PICKER_STATE,
      {
        baseSelectedSlug: "folder",
        requestId: 1,
        slug: "star",
        type: "start",
      },
    );
    const second = transitionBundledIconPicker(first, {
      baseSelectedSlug: "folder",
      requestId: 2,
      slug: "heart",
      type: "start",
    });

    // Stale completion from request 1 is ignored.
    expect(
      transitionBundledIconPicker(second, {
        currentSelectedSlug: "folder",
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
    expect(getDisplayedBundledIconSlug(failed, "folder")).toBe("folder");
  });

  test("reset clears in-flight and error states on subject change", () => {
    const saving = transitionBundledIconPicker(
      INITIAL_BUNDLED_ICON_PICKER_STATE,
      {
        baseSelectedSlug: "folder",
        requestId: 5,
        slug: "star",
        type: "start",
      },
    );
    const reset = transitionBundledIconPicker(saving, { type: "reset" });
    expect(reset).toEqual(INITIAL_BUNDLED_ICON_PICKER_STATE);
    expect(
      transitionBundledIconPicker(reset, {
        currentSelectedSlug: "folder",
        requestId: 5,
        type: "succeed",
      }),
    ).toBe(reset);
  });
});
