/**
 * Moves focus from the top of a listing back to its search box, keeping it in
 * view and placing the caret at the end of any typed query.
 */
export function focusSearchQueryInput(
  input: HTMLInputElement | null | undefined,
): boolean {
  if (!input || input.disabled) {
    return false;
  }
  input.focus();
  input.scrollIntoView?.({ block: "nearest" });
  const end = input.value.length;
  if (end > 0) {
    input.setSelectionRange(end, end);
  }
  return input.ownerDocument.activeElement === input;
}
