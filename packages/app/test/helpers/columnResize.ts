import { spyOn } from "bun:test";
import { fireEvent } from "@testing-library/react";

/** The width each of a table's columns is laid out at, as its `<col>` has it. */
export function colWidths(container: HTMLElement): string[] {
  return [...container.querySelectorAll("col")].map((col) => col.style.width);
}

/** What `localStorage` holds under `key`, parsed; null when it holds nothing. */
export function readStoredJson(key: string): unknown {
  const stored = globalThis.localStorage.getItem(key);
  return stored === null ? null : JSON.parse(stored);
}

/**
 * There is no layout here, so each heading reports the width its column would
 * be drawn at: the chosen one when its `<col>` carries pixels, otherwise what
 * `drawnWidth` gives for it.
 */
export function mockHeadingWidths(
  drawnWidth: (heading: HTMLElement, index: number) => number | undefined,
) {
  return spyOn(
    HTMLElement.prototype,
    "getBoundingClientRect",
  ).mockImplementation(function (this: HTMLElement) {
    const table = this.closest("table");
    const index = this instanceof HTMLTableCellElement ? this.cellIndex : -1;
    const col = table?.querySelectorAll("col")[index];
    const chosen = col?.style.width.endsWith("px")
      ? Number.parseFloat(col.style.width)
      : Number.NaN;
    const width = Number.isNaN(chosen)
      ? (drawnWidth(this, index) ?? 0)
      : chosen;
    return new DOMRect(0, 0, width, 24);
  });
}

export function pressHandle(
  handle: HTMLElement,
  clientX: number,
  pointerId = 1,
): void {
  fireEvent.pointerDown(handle, {
    button: 0,
    clientX,
    isPrimary: true,
    pointerId,
  });
}

/** Two presses that move nothing, then the double-click a browser reports. */
export function doubleClickHandle(handle: HTMLElement): void {
  for (const pointerId of [1, 2]) {
    pressHandle(handle, 500, pointerId);
    fireEvent.pointerUp(handle, { pointerId });
  }
  fireEvent.doubleClick(handle);
}
