// The row a keyboard user lands on first: the roving tab stop of a row list.
const FIRST_ROW_SELECTOR =
  '[data-keyboard-item-key][tabindex="0"]:not(:disabled)';

/**
 * Moves focus from a search box to the first row under `root`, the ArrowDown
 * hand-off `SearchQueryInput` asks its host for. Returns whether a row took
 * focus, so the box leaves the key alone when there is none.
 */
export function focusFirstResultRow(root: ParentNode | null): boolean {
  const target = root?.querySelector<HTMLElement>(FIRST_ROW_SELECTOR);
  if (!target) {
    return false;
  }
  target.focus();
  return true;
}
