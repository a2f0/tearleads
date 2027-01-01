import { useRef } from "react";
import {
  MiniAppModalBackdrop,
  MiniAppModalBusyOverlay,
  MiniAppModalPanel,
} from "./MiniAppModal";
import { useModalEscapeAndFocusRestore } from "./useModalEscapeAndFocusRestore";

const ignoreEscape = () => undefined;

/**
 * Covers the window while an action runs that has no dialog of its own and
 * cannot be cancelled. Render it only while the action runs.
 */
export function MiniAppBusyDialog({
  description,
  label,
}: {
  description?: string | undefined;
  label: string;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  useModalEscapeAndFocusRestore(ignoreEscape, panelRef, {
    escapeDisabled: true,
  });

  return (
    <MiniAppModalBackdrop layer="raised" role="presentation">
      <MiniAppModalPanel
        ref={panelRef}
        aria-label={label}
        aria-modal="true"
        role="dialog"
      >
        <MiniAppModalBusyOverlay description={description} label={label} />
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}
