import {
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

const TOOLBAR_CONTROL_SELECTOR = "button:not(:disabled)";

function getEnabledToolbarControls(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(TOOLBAR_CONTROL_SELECTOR),
  ).filter(
    (control) =>
      !control.hidden &&
      control.closest("[hidden], [aria-hidden='true']") === null,
  );
}

function syncRovingTabIndex(
  container: HTMLElement,
  activeControl: HTMLElement | null,
): void {
  const controls = getEnabledToolbarControls(container);
  if (controls.length === 0) {
    return;
  }
  const chosen =
    activeControl && controls.includes(activeControl)
      ? activeControl
      : controls[0];
  for (const control of controls) {
    control.tabIndex = control === chosen ? 0 : -1;
  }
}

/**
 * WAI-ARIA `role="toolbar"` roving tabindex: the entire toolbar occupies a
 * single Tab stop, and Left/Right/Home/End move focus across its enabled
 * buttons. Uses a callback ref so conditionally-mounted toolbars always attach
 * and observes button additions/removals/disabled changes so the active stop
 * never vanishes.
 */
export function useRovingToolbar<
  TElement extends HTMLElement = HTMLDivElement,
>() {
  const [container, setContainer] = useState<TElement | null>(null);
  const activeRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!container) {
      return;
    }
    const sync = () => {
      const focused =
        document.activeElement instanceof HTMLElement &&
        container.contains(document.activeElement)
          ? document.activeElement
          : activeRef.current;
      syncRovingTabIndex(container, focused);
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(container, {
      attributeFilter: ["disabled", "hidden"],
      attributes: true,
      childList: true,
      subtree: true,
    });
    return () => observer.disconnect();
  }, [container]);

  const onFocusCapture = useCallback(
    (event: ReactFocusEvent<TElement>) => {
      const target = event.target;
      if (
        !container ||
        !(target instanceof HTMLElement) ||
        !target.matches(TOOLBAR_CONTROL_SELECTOR)
      ) {
        return;
      }
      activeRef.current = target;
      syncRovingTabIndex(container, target);
    },
    [container],
  );

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<TElement>) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
        return;
      }
      if (!container) {
        return;
      }
      const controls = getEnabledToolbarControls(container);
      if (controls.length <= 1) {
        return;
      }
      const current =
        event.target instanceof HTMLElement
          ? controls.indexOf(event.target)
          : -1;
      if (current < 0) {
        return;
      }

      let nextIndex: number;
      switch (event.key) {
        case "ArrowRight":
          nextIndex = (current + 1) % controls.length;
          break;
        case "ArrowLeft":
          nextIndex = (current - 1 + controls.length) % controls.length;
          break;
        case "Home":
          nextIndex = 0;
          break;
        case "End":
          nextIndex = controls.length - 1;
          break;
        default:
          return;
      }

      const next = controls[nextIndex];
      if (!next) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      activeRef.current = next;
      syncRovingTabIndex(container, next);
      next.focus();
    },
    [container],
  );

  return { onFocusCapture, onKeyDown, ref: setContainer };
}
