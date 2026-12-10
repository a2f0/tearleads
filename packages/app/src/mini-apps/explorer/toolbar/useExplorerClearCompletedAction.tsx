import { useWindowTitleBarAction } from "@tearleads/windowing";
import { useMemo } from "react";
import { TrashIcon } from "../../../components/icons/themedIcons";

// Module-level icon element: the title-bar registry compares registered
// actions structurally (Object.is per field), so a stable icon element keeps
// an unchanged action from re-registering across renders.
const CLEAR_COMPLETED_ICON = <TrashIcon aria-hidden size={18} />;

// Sits left of the hub's persistent navigation icon (priority 50/60 — highest
// priority renders leftmost).
const CLEAR_COMPLETED_ACTION_PRIORITY = 100;

/**
 * Registers a diagnostics-hub tab's "Clear completed" action in the shared
 * window/routed toolbar. Acts at once without confirmation because it only
 * clears local in-memory completed history (never durable pending queues).
 */
export function useExplorerClearCompletedAction({
  disabled,
  id,
  label,
  onClear,
  show = true,
}: {
  disabled: boolean;
  id: string;
  label: string;
  onClear: () => void;
  show?: boolean | undefined;
}): void {
  useWindowTitleBarAction(
    useMemo(
      () =>
        show
          ? {
              disabled,
              icon: CLEAR_COMPLETED_ICON,
              id,
              label,
              onClick: onClear,
              priority: CLEAR_COMPLETED_ACTION_PRIORITY,
            }
          : null,
      [disabled, id, label, onClear, show],
    ),
  );
}
