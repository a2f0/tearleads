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
// of the pane. Client rects are measured from the layout viewport (shifted by
// `-window.scrollY`). In spec-compliant browsers `pageTop - window.scrollY`
// equals `offsetTop`, so this only changes behavior on iOS Safari — where
// `offsetTop` tracks `scrollY` alongside `rect` (which would double-count the
// scroll offset) and `Math.max(0, ...)` absorbs iOS's sub-pixel rounding
// mismatch (e.g. `pageTop: 63.5` vs `scrollY: 64`) and transient scroll lag.
function measureSheetKeyboardArea(
  sheet: HTMLElement,
): SheetKeyboardArea | null {
  const container = sheet.parentElement;
  const viewport = window.visualViewport;
  if (!container || !viewport) {
    return null;
  }
  const rect = container.getBoundingClientRect();
  const scrollY = window.scrollY || 0;
  const viewportTop = Number.isFinite(viewport.pageTop)
    ? Math.max(0, viewport.pageTop - scrollY)
    : viewport.offsetTop;
  const visibleTop = Math.max(rect.top, viewportTop);
  const visibleBottom = Math.min(rect.bottom, viewportTop + viewport.height);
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
    const container = sheet?.parentElement ?? null;
    if (!enabled || !sheet || !container) {
      setArea(null);
      return;
    }
    const update = () => {
      const next = measureSheetKeyboardArea(sheet);
      setArea((current) => (sameArea(current, next) ? current : next));
    };
    const viewport = window.visualViewport;
    // Observe the container itself so delayed `100dvh` reflows that settle
    // after `window`/`visualViewport` `resize` still update the inset.
    const observer =
      typeof ResizeObserver === "function" ? new ResizeObserver(update) : null;
    observer?.observe(container);
    update();
    viewport?.addEventListener("resize", update);
    viewport?.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, { passive: true });
    return () => {
      observer?.disconnect();
      viewport?.removeEventListener("resize", update);
      viewport?.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update);
    };
  }, [enabled, sheetRef]);

  return enabled ? area : null;
}
