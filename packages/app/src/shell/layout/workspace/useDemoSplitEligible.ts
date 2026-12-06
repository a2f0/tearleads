import { WINDOWED_LAYOUT_MIN_WIDTH_PX } from "@tearleads/windowing";
import { useEffect, useState } from "react";

const DEMO_SPLIT_NARROW_QUERY = `(max-width: ${WINDOWED_LAYOUT_MIN_WIDTH_PX - 1}px)`;

function readDemoSplitEligible(): boolean {
  if (window.matchMedia(DEMO_SPLIT_NARROW_QUERY).matches) {
    return false;
  }
  return window.innerWidth >= WINDOWED_LAYOUT_MIN_WIDTH_PX;
}

/**
 * Whether the viewport is wide enough (>= 1024px) to show the two demo peers
 * side by side in routed/tablet mode. Below this line, the demo shows one
 * routed peer at a time with a taskbar peer switcher while keeping both peer
 * runtimes mounted.
 */
export function useDemoSplitEligible(enabled: boolean): boolean {
  const [eligible, setEligible] = useState(() =>
    enabled ? readDemoSplitEligible() : false,
  );

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const narrowQuery = window.matchMedia(DEMO_SPLIT_NARROW_QUERY);
    const update = () => setEligible(readDemoSplitEligible());
    update();
    narrowQuery.addEventListener("change", update);
    window.addEventListener("resize", update);
    return () => {
      narrowQuery.removeEventListener("change", update);
      window.removeEventListener("resize", update);
    };
  }, [enabled]);

  return enabled && eligible;
}
