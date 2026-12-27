import { expect } from "bun:test";
import { fireEvent } from "@testing-library/react";

export interface SidebarKeyboardResizeExpectations {
  readonly end: string;
  readonly home: string;
  readonly right: string;
  readonly shiftLeft: string;
}

/** Verifies ArrowRight, Shift+ArrowLeft, Home, and End steps on a sidebar resize handle. */
export function expectSidebarKeyboardResize(
  handle: HTMLElement,
  expected: SidebarKeyboardResizeExpectations,
): void {
  const steps: ReadonlyArray<readonly [KeyboardEventInit, string]> = [
    [{ key: "ArrowRight" }, expected.right],
    [{ key: "ArrowLeft", shiftKey: true }, expected.shiftLeft],
    [{ key: "Home" }, expected.home],
    [{ key: "End" }, expected.end],
  ];
  for (const [eventInit, expectedValue] of steps) {
    fireEvent.keyDown(handle, eventInit);
    expect(handle.getAttribute("aria-valuenow")).toBe(expectedValue);
  }
}
