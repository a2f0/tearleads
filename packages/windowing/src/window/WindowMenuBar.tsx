import {
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import "./WindowMenuBar.css";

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
  menuCount: number;
  moveTrigger: (fromIndex: number, delta: number, openMoved: boolean) => void;
  openIndex: number | null;
  openMenuAt: (index: number, focusEdge: "first" | "last") => void;
}): void {
  const { close, event, focusTrigger, index, menuCount, moveTrigger } = params;
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  const isOpen = params.openIndex !== null;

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
  moveTrigger: (fromIndex: number, delta: number, openMoved: boolean) => void;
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
  openIndex: number | null,
  close: () => void,
): void {
  useEffect(() => {
    if (openIndex === null) return;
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
  }, [barRef, openIndex, close]);
}

function WindowMenuBarItem(params: {
  close: () => void;
  dropdownRef: RefObject<HTMLDivElement | null>;
  focusTrigger: (index: number) => void;
  index: number;
  isOpen: boolean;
  isTabbable: boolean;
  menu: WindowMenu;
  menuCount: number;
  moveTrigger: (fromIndex: number, delta: number, openMoved: boolean) => void;
  openIndex: number | null;
  openMenuAt: (index: number, focusEdge: "first" | "last") => void;
  setActiveIndex: (index: number) => void;
  setOpenIndex: (index: number | null) => void;
  setTriggerRef: (element: HTMLButtonElement | null) => void;
}) {
  const { index, isOpen, menu } = params;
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
        onClick={() => {
          params.setActiveIndex(index);
          params.setOpenIndex(isOpen ? null : index);
        }}
        onFocus={() => params.setActiveIndex(index)}
        onKeyDown={(event) =>
          handleMenuTriggerKeyDown({
            close: params.close,
            event,
            focusTrigger: params.focusTrigger,
            index,
            menuCount: params.menuCount,
            moveTrigger: params.moveTrigger,
            openIndex: params.openIndex,
            openMenuAt: params.openMenuAt,
          })
        }
        onMouseEnter={() => {
          if (params.openIndex !== null) {
            params.setActiveIndex(index);
            params.setOpenIndex(index);
          }
        }}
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
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const barRef = useRef<HTMLDivElement>(null);
  const triggerRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const pendingFocusEdgeRef = useRef<"first" | "last" | null>(null);

  const close = useCallback(() => setOpenIndex(null), []);
  const focusTrigger = useCallback((index: number) => {
    setActiveIndex(index);
    triggerRefs.current[index]?.focus();
  }, []);
  const openMenuAt = useCallback(
    (index: number, focusEdge: "first" | "last" | null = null) => {
      pendingFocusEdgeRef.current = focusEdge;
      setActiveIndex(index);
      setOpenIndex(index);
    },
    [],
  );

  useEffect(() => {
    if (openIndex === null) return;
    const focusEdge = pendingFocusEdgeRef.current;
    pendingFocusEdgeRef.current = null;
    if (focusEdge) {
      const items = getEnabledMenuButtons(dropdownRef.current);
      const target = focusEdge === "last" ? items[items.length - 1] : items[0];
      target?.focus();
    }
  }, [openIndex]);

  useMenuBarOutsideDismiss(barRef, openIndex, close);

  const moveTrigger = useCallback(
    (fromIndex: number, delta: number, openMoved: boolean) => {
      if (menus.length === 0) return;
      const nextIndex = (fromIndex + delta + menus.length) % menus.length;
      if (openMoved) openMenuAt(nextIndex, "first");
      else focusTrigger(nextIndex);
    },
    [focusTrigger, menus.length, openMenuAt],
  );

  const tabbableIndex = Math.min(activeIndex, Math.max(0, menus.length - 1));

  return (
    <div ref={barRef} className="window-menubar" role="menubar">
      {menus.map((menu, i) => (
        <WindowMenuBarItem
          close={close}
          dropdownRef={dropdownRef}
          focusTrigger={focusTrigger}
          index={i}
          isOpen={openIndex === i}
          isTabbable={tabbableIndex === i}
          key={menu.label}
          menu={menu}
          menuCount={menus.length}
          moveTrigger={moveTrigger}
          openIndex={openIndex}
          openMenuAt={openMenuAt}
          setActiveIndex={setActiveIndex}
          setOpenIndex={setOpenIndex}
          setTriggerRef={(element) => {
            triggerRefs.current[i] = element;
          }}
        />
      ))}
    </div>
  );
}
