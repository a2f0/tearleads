import { useWindowTitleBarAction } from "@tearleads/windowing";
import { useMemo } from "react";
import { MagnifyingGlassIcon } from "../../../components/icons/themedIcons";
import { useDocumentFindHeaderSlot } from "./DocumentFindScope";
import { DOCUMENT_FIND_LABELS } from "./documentFindLabels";

const DOCUMENT_FIND_TOOLBAR_ICON = (
  <MagnifyingGlassIcon aria-hidden size={18} />
);

// Sits beside Edit / New Note (100) and ahead of History (90) so Explorer's
// Get Info stays penultimate.
const DOCUMENT_FIND_TOOLBAR_PRIORITY = 95;

/**
 * Registers the pane toolbar's Find toggle action while a searchable document
 * is mounted, giving routed/touch hosts an explicit entry point alongside
 * Cmd+F / Ctrl+F. A host that draws Find in its header needs no toggle.
 */
export function useDocumentFindToolbarAction(params: {
  readonly disabled?: boolean | undefined;
  readonly enabled?: boolean | undefined;
  readonly id?: string | undefined;
  readonly isOpen: boolean;
  readonly onToggle: () => void;
}): void {
  const {
    disabled = false,
    enabled = true,
    id = "document-find",
    isOpen,
    onToggle,
  } = params;
  const inHeader = useDocumentFindHeaderSlot() !== null;

  const action = useMemo(
    () =>
      enabled && !inHeader
        ? {
            disabled,
            icon: DOCUMENT_FIND_TOOLBAR_ICON,
            id,
            label: DOCUMENT_FIND_LABELS.toolbarAction,
            onClick: onToggle,
            pressed: isOpen,
            priority: DOCUMENT_FIND_TOOLBAR_PRIORITY,
          }
        : null,
    [disabled, enabled, id, inHeader, isOpen, onToggle],
  );

  useWindowTitleBarAction(action);
}
