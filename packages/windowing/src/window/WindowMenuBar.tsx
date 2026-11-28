import {
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useReducer,
  useRef,
} from "react";
import "./WindowMenuBar.css";
import {
  INITIAL_WINDOW_MENU_BAR_STATE,
  transitionWindowMenuBar,
  type WindowMenuBarEvent,
  type WindowMenuBarState,
  type WindowMenuFocusEdge,
} from "./windowMenuBarMachine";

export interface WindowMenuItem {
  disabled?: boolean;
  id: string;
  label: string;
  onClick: () => void;
}

interface WindowMenu {
  label: string;
  items: WindowMenuItem[];
}

function getEnabledMenuButtons(dropdown: HTMLElement | null): HTMLElement[] {
  if (!dropdown) {
    return [];
  }
  return Array.from(
    dropdown.querySelectorAll<HTMLElement>("button:not(:disabled)"),
  );
}

function getNextDropdownItem(
  key: string,
  items: HTMLElement[],
  current: number,
): HTMLElement | undefined {
  switch (key) {
    case "ArrowDown":
      return items[(current + 1) % items.length];
    case "ArrowUp":
      return items[current <= 0 ? items.length - 1 : current - 1];
    case "Home":
      return items[0];
    case "End":
      return items[items.length - 1];
    default:
      return undefined;
  }
}

function handleMenuTriggerKeyDown(params: {
  close: () => void;
  event: ReactKeyboardEvent<HTMLButtonElement>;
  focusTrigger: (index: number) => void;
  index: number;
  isOpen: boolean;
  menuCount: number;
  moveTrigger: (fromIndex: number, delta: -1 | 1, openMoved: boolean) => void;
  openMenuAt: (index: number, focusEdge: WindowMenuFocusEdge) => void;
}): void {
  const { close, event, focusTrigger, index, isOpen, menuCount, moveTrigger } =
    params;
  if (event.altKey || event.ctrlKey || event.metaKey) return;

  switch (event.key) {
    case "ArrowRight":
      event.preventDefault();
      event.stopPropagation();
      moveTrigger(index, 1, isOpen);
      return;
    case "ArrowLeft":
      event.preventDefault();
      event.stopPropagation();
      moveTrigger(index, -1, isOpen);
      return;
    case "Home":
      event.preventDefault();
      event.stopPropagation();
      if (isOpen) params.openMenuAt(0, "first");
      else focusTrigger(0);
      return;
    case "End": {
      event.preventDefault();
      event.stopPropagation();
      const last = Math.max(0, menuCount - 1);
      if (isOpen) params.openMenuAt(last, "first");
      else focusTrigger(last);
      return;
    }
    case "ArrowDown":
    case "Enter":
    case " ":
      event.preventDefault();
      event.stopPropagation();
      params.openMenuAt(index, "first");
      return;
    case "ArrowUp":
      event.preventDefault();
      event.stopPropagation();
      params.openMenuAt(index, "last");
      return;
    case "Escape":
      if (isOpen) {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
      return;
    case "Tab":
      if (isOpen) close();
      return;
  }
}

function handleMenuDropdownKeyDown(params: {
  close: () => void;
  dropdown: HTMLElement | null;
  event: ReactKeyboardEvent<HTMLDivElement>;
  focusTrigger: (index: number) => void;
  menuIndex: number;
  moveTrigger: (fromIndex: number, delta: -1 | 1, openMoved: boolean) => void;
}): void {
  const { close, dropdown, event, focusTrigger, menuIndex, moveTrigger } =
    params;
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    close();
    focusTrigger(menuIndex);
    return;
  }
  if (event.key === "Tab") {
    close();
    return;
  }
  if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
    event.preventDefault();
    event.stopPropagation();
    moveTrigger(menuIndex, event.key === "ArrowRight" ? 1 : -1, true);
    return;
  }

  const items = getEnabledMenuButtons(dropdown);
  if (items.length === 0) return;
  const current =
    event.target instanceof HTMLElement ? items.indexOf(event.target) : -1;
  const next = getNextDropdownItem(event.key, items, current);
  if (next) {
    event.preventDefault();
    event.stopPropagation();
    next.focus();
  }
}

function WindowMenuBarDropdown(params: {
  close: () => void;
  dropdownRef: RefObject<HTMLDivElement | null>;
  items: WindowMenuItem[];
  onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}) {
  return (
    <div
      ref={params.dropdownRef}
      className="window-menubar-dropdown"
      role="menu"
      onKeyDown={params.onKeyDown}
    >
      {params.items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="menuitem"
          tabIndex={-1}
          disabled={item.disabled}
          onClick={() => {
            if (item.disabled) return;
            item.onClick();
            params.close();
          }}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

function useMenuBarOutsideDismiss(
  barRef: RefObject<HTMLDivElement | null>,
  isOpen: boolean,
  close: () => void,
): void {
  useEffect(() => {
    if (!isOpen) return;
    function handleMouseDown(e: MouseEvent) {
      const target = e.target;
      if (
        !(target instanceof Node) ||
        (barRef.current && !barRef.current.contains(target))
      ) {
        close();
      }
    }
    document.addEventListener("mousedown", handleMouseDown);
    return () => document.removeEventListener("mousedown", handleMouseDown);
  }, [barRef, isOpen, close]);
}

function WindowMenuBarItem(params: {
  anyOpen: boolean;
  close: () => void;
  dispatch: (event: WindowMenuBarEvent) => void;
  dropdownRef: RefObject<HTMLDivElement | null>;
  focusTrigger: (index: number) => void;
  index: number;
  isOpen: boolean;
  isTabbable: boolean;
  menu: WindowMenu;
  menuCount: number;
  moveTrigger: (fromIndex: number, delta: -1 | 1, openMoved: boolean) => void;
  openMenuAt: (index: number, focusEdge: WindowMenuFocusEdge) => void;
  setTriggerRef: (element: HTMLButtonElement | null) => void;
}) {
  const { dispatch, index, isOpen, menu } = params;
  return (
    <div className="window-menubar-item">
      <button
        ref={params.setTriggerRef}
        type="button"
        role="menuitem"
        aria-haspopup="true"
        aria-expanded={isOpen}
        tabIndex={params.isTabbable ? 0 : -1}
        className={
          isOpen
            ? "window-menubar-trigger window-menubar-trigger--active"
            : "window-menubar-trigger"
        }
        onClick={() => dispatch({ index, type: "toggle-trigger" })}
        onFocus={() => dispatch({ index, type: "focus-trigger" })}
        onKeyDown={(event) =>
          handleMenuTriggerKeyDown({
            close: params.close,
            event,
            focusTrigger: params.focusTrigger,
            index,
            isOpen: params.anyOpen,
            menuCount: params.menuCount,
            moveTrigger: params.moveTrigger,
            openMenuAt: params.openMenuAt,
          })
        }
        onMouseEnter={() => dispatch({ index, type: "hover-trigger" })}
      >
        {menu.label}
      </button>
      {isOpen && (
        <WindowMenuBarDropdown
          close={params.close}
          dropdownRef={params.dropdownRef}
          items={menu.items}
          onKeyDown={(event) =>
            handleMenuDropdownKeyDown({
              close: params.close,
              dropdown: params.dropdownRef.current,
              event,
              focusTrigger: params.focusTrigger,
              menuIndex: index,
              moveTrigger: params.moveTrigger,
            })
          }
        />
      )}
    </div>
  );
}

export function WindowMenuBar({ menus }: { menus: WindowMenu[] }) {
  const [state, dispatch] = useReducer(
    (current: WindowMenuBarState, event: WindowMenuBarEvent) =>
      transitionWindowMenuBar(current, event, menus.length),
    INITIAL_WINDOW_MENU_BAR_STATE,
  );
  const barRef = useRef<HTMLDivElement>(null);
  const triggerRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const dropdownRef = useRef<HTMLDivElement>(null);

  const close = useCallback(() => dispatch({ type: "close" }), []);
  const focusTrigger = useCallback((index: number) => {
    dispatch({ index, type: "focus-trigger" });
    triggerRefs.current[index]?.focus();
  }, []);
  const openMenuAt = useCallback(
    (index: number, focusEdge: WindowMenuFocusEdge) => {
      dispatch({ focusEdge, index, type: "open-menu" });
    },
    [],
  );
  const moveTrigger = useCallback(
    (fromIndex: number, delta: -1 | 1, openMoved: boolean) => {
      if (menus.length === 0) return;
      dispatch({ delta, fromIndex, openMoved, type: "move-trigger" });
      if (!openMoved) {
        const nextIndex = (fromIndex + delta + menus.length) % menus.length;
        triggerRefs.current[nextIndex]?.focus();
      }
    },
    [menus.length],
  );

  const openIndex = state.status === "open" ? state.openIndex : null;
  const focusEdge = state.status === "open" ? state.focusEdge : null;
  const focusRequestId = state.status === "open" ? state.focusRequestId : 0;

  useEffect(() => {
    if (openIndex === null || focusEdge === null || focusRequestId <= 0) {
      return;
    }
    const items = getEnabledMenuButtons(dropdownRef.current);
    const target = focusEdge === "last" ? items[items.length - 1] : items[0];
    if (target) {
      target.focus();
    } else {
      triggerRefs.current[openIndex]?.focus();
    }
  }, [focusEdge, focusRequestId, openIndex]);

  useMenuBarOutsideDismiss(barRef, state.status === "open", close);

  const tabbableIndex = Math.min(
    state.activeIndex,
    Math.max(0, menus.length - 1),
  );

  return (
    <div ref={barRef} className="window-menubar" role="menubar">
      {menus.map((menu, i) => (
        <WindowMenuBarItem
          anyOpen={state.status === "open"}
          close={close}
          dispatch={dispatch}
          dropdownRef={dropdownRef}
          focusTrigger={focusTrigger}
          index={i}
          isOpen={openIndex === i}
          isTabbable={tabbableIndex === i}
          key={menu.label}
          menu={menu}
          menuCount={menus.length}
          moveTrigger={moveTrigger}
          openMenuAt={openMenuAt}
          setTriggerRef={(element) => {
            triggerRefs.current[i] = element;
          }}
        />
      ))}
    </div>
  );
}
