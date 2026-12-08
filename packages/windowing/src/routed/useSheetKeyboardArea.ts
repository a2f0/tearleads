import { type RefObject, useLayoutEffect, useState } from "react";

/**
 * The part of the launcher sheet's container left visible above a software
 * keyboard: how far the keyboard covers the container's bottom edge, and the
 * height still visible above it.
 */
export interface SheetKeyboardArea {
  available: number;
  inset: number;
}

function sameArea(a: SheetKeyboardArea | null, b: SheetKeyboardArea | null) {
  return a?.available === b?.available && a?.inset === b?.inset;
}

// The sheet is positioned against its parent, the routed pane. A browser that
// keeps the layout viewport when the keyboard opens (iOS Safari, Chrome for
// Android) only shrinks the visual viewport, so the keyboard covers the bottom
// of the pane; a WebView that resizes for the keyboard leaves no inset. Client
// rects and the visual viewport's offset are both measured from the layout
// viewport.
function measureSheetKeyboardArea(
  sheet: HTMLElement,
): SheetKeyboardArea | null {
  const container = sheet.parentElement;
  const viewport = window.visualViewport;
  if (!container || !viewport) {
    return null;
  }
  const rect = container.getBoundingClientRect();
  const visibleTop = Math.max(rect.top, viewport.offsetTop);
  const visibleBottom = Math.min(
    rect.bottom,
    viewport.offsetTop + viewport.height,
  );
  return {
    available: Math.max(0, Math.round(visibleBottom - visibleTop)),
    inset: Math.max(0, Math.round(rect.bottom - visibleBottom)),
  };
}

/**
 * Tracks the room above the software keyboard while `enabled`, so an open
 * launcher sheet can rise above the keyboard and grow into the space left.
 * Returns null while disabled or when the browser cannot report it.
 */
export function useSheetKeyboardArea(
  sheetRef: RefObject<HTMLElement | null>,
  enabled: boolean,
): SheetKeyboardArea | null {
  const [area, setArea] = useState<SheetKeyboardArea | null>(null);

  // Measured before paint, so a sheet raised for the keyboard never draws a
  // frame at the stylesheet's unmeasured fallbacks.
  useLayoutEffect(() => {
    const sheet = sheetRef.current;
    if (!enabled || !sheet) {
      setArea(null);
      return;
    }
    const update = () => {
      const next = measureSheetKeyboardArea(sheet);
      setArea((current) => (sameArea(current, next) ? current : next));
    };
    const viewport = window.visualViewport;
    update();
    viewport?.addEventListener("resize", update);
    viewport?.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    return () => {
      viewport?.removeEventListener("resize", update);
      viewport?.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [enabled, sheetRef]);

  return enabled ? area : null;
}
