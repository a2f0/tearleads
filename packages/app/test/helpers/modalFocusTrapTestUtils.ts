import { expect } from "bun:test";
import { act } from "@testing-library/react";

export function dispatchTab(options: KeyboardEventInit = {}): boolean {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    key: "Tab",
    ...options,
  });
  document.dispatchEvent(event);
  return event.defaultPrevented;
}

export function mountFocusedOpener(label = "Opener"): {
  cleanupOpener: () => void;
  opener: HTMLButtonElement;
} {
  const opener = document.createElement("button");
  opener.type = "button";
  opener.textContent = label;
  document.body.append(opener);
  act(() => {
    opener.focus();
  });
  return {
    cleanupOpener: () => opener.remove(),
    opener,
  };
}

export function expectFocusWrapBoundaries(
  first: HTMLElement,
  last: HTMLElement,
): void {
  act(() => {
    first.focus();
  });
  expect(dispatchTab({ shiftKey: true })).toBe(true);
  expect(document.activeElement).toBe(last);

  expect(dispatchTab()).toBe(true);
  expect(document.activeElement).toBe(first);
}

export function expectBusyFocusTrap(
  dialog: HTMLElement,
  outside: HTMLElement,
): void {
  act(() => {
    outside.focus();
  });
  expect(document.activeElement).toBe(outside);
  expect(dispatchTab()).toBe(true);
  expect(document.activeElement).toBe(dialog);
  expect(dialog.getAttribute("tabindex")).toBe("-1");
  expect(dispatchTab({ shiftKey: true })).toBe(true);
  expect(document.activeElement).toBe(dialog);
}
