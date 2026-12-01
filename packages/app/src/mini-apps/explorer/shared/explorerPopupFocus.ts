/**
 * Whether focus sits in a dialog or popup menu, which Explorer's one-shot
 * auto-focus must never take it from.
 */
export function isFocusInExplorerPopup(doc: Document): boolean {
  const active = doc.activeElement;
  return (
    active instanceof HTMLElement &&
    active.closest(
      '[role="dialog"], [role="alertdialog"], [role="menu"], .menu',
    ) !== null
  );
}
