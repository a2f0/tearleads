/**
 * Keeps a held key's remaining auto-repeat from acting on the element it just
 * moved focus to. ArrowUp held past a listing's top row lands in its search
 * box, where each further repeat would move the caret to the start of the
 * query. Releasing the key, pressing any key afresh, or leaving the element
 * ends it.
 */
export function swallowHeldKeyRepeat(
  target: Element | null,
  key: string,
): void {
  if (!target) {
    return;
  }
  const onKeyDown = (event: Event): void => {
    const keyEvent = event as KeyboardEvent;
    if (keyEvent.key === key && keyEvent.repeat) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    release();
  };
  const onKeyUp = (event: Event): void => {
    if ((event as KeyboardEvent).key === key) {
      release();
    }
  };
  const release = (): void => {
    target.removeEventListener("keydown", onKeyDown);
    target.removeEventListener("keyup", onKeyUp);
    target.removeEventListener("blur", release);
  };
  target.addEventListener("keydown", onKeyDown);
  target.addEventListener("keyup", onKeyUp);
  target.addEventListener("blur", release);
}
