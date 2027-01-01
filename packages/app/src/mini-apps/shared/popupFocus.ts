/**
 * Whether focus sits in a dialog, a popup menu or the open launcher sheet,
 * which a one-shot auto-focus must never take it from.
 */
export function isFocusInPopup(doc: Document): boolean {
  const active = doc.activeElement;
  return (
    active instanceof HTMLElement &&
    active.closest(
      '[role="dialog"], [role="alertdialog"], [role="menu"], .menu, .routed-pane-sheet[data-open="true"]',
    ) !== null
  );
}
