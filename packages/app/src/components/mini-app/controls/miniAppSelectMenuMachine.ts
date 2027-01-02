import type { KeyboardEvent } from "react";

export type MiniAppSelectMenuState =
  | { readonly status: "closed" }
  | {
      readonly highlightedId: string | null;
      readonly searchQuery: string;
      readonly status: "open";
    };

export type MiniAppSelectMenuEvent =
  | {
      readonly highlightedId: string | null;
      readonly searchQuery?: string | undefined;
      readonly type: "open";
    }
  | { readonly type: "close" }
  | { readonly highlightedId: string; readonly type: "highlight" }
  | {
      readonly highlightedId: string | null;
      readonly searchQuery: string;
      readonly type: "set-search-query";
    };

export const INITIAL_SELECT_MENU_STATE: MiniAppSelectMenuState = {
  status: "closed",
};

export function transitionMiniAppSelectMenuState(
  state: MiniAppSelectMenuState,
  event: MiniAppSelectMenuEvent,
): MiniAppSelectMenuState {
  switch (event.type) {
    case "open":
      return {
        highlightedId: event.highlightedId,
        searchQuery: event.searchQuery ?? "",
        status: "open",
      };
    case "close":
      return state.status === "closed" ? state : INITIAL_SELECT_MENU_STATE;
    case "highlight":
      if (
        state.status === "closed" ||
        state.highlightedId === event.highlightedId
      ) {
        return state;
      }
      return {
        ...state,
        highlightedId: event.highlightedId,
      };
    case "set-search-query":
      if (state.status === "closed") {
        return state;
      }
      return {
        highlightedId: event.highlightedId,
        searchQuery: event.searchQuery,
        status: "open",
      };
  }
}

export interface MiniAppSelectMenuKeyControls {
  closeAndFocusTrigger: () => void;
  commitSelection: () => void;
  highlightEdge: (edge: "end" | "start") => void;
  moveHighlight: (direction: -1 | 1) => void;
  open: boolean;
  openList: (initialSearchQuery?: string) => void;
  optionCount: number;
  searchable: boolean;
}

export function getOptionIndex(
  options: ReadonlyArray<{ readonly id: string }>,
  optionId: string,
): number {
  return options.findIndex((option) => option.id === optionId);
}

export function getNextOptionIndex(params: {
  currentId: string;
  direction: -1 | 1;
  options: ReadonlyArray<{ readonly id: string }>;
}): number {
  const { currentId, direction, options } = params;
  if (options.length === 0) {
    return -1;
  }

  const currentIndex = getOptionIndex(options, currentId);
  if (currentIndex < 0) {
    return direction > 0 ? 0 : options.length - 1;
  }

  return (currentIndex + direction + options.length) % options.length;
}

export function getOptionElementId(listboxId: string, index: number): string {
  return `${listboxId}-option-${index}`;
}

export function resolveHighlightMeta(params: {
  listboxId: string;
  open: boolean;
  rawHighlightedId: string | null;
  visibleOptions: ReadonlyArray<{ readonly id: string }>;
}): { activeDescendant: string | undefined; highlightedId: string } {
  const { listboxId, open, rawHighlightedId, visibleOptions } = params;
  const rawIndex =
    open && rawHighlightedId !== null
      ? getOptionIndex(visibleOptions, rawHighlightedId)
      : -1;
  const effectiveIndex =
    open && rawIndex < 0 && visibleOptions.length > 0 ? 0 : rawIndex;
  return {
    activeDescendant:
      open && effectiveIndex >= 0
        ? getOptionElementId(listboxId, effectiveIndex)
        : undefined,
    highlightedId:
      effectiveIndex >= 0
        ? (visibleOptions[effectiveIndex]?.id ?? "")
        : (rawHighlightedId ?? ""),
  };
}

function isPrintableTypeaheadKey(event: KeyboardEvent<HTMLButtonElement>) {
  return (
    event.key.length === 1 &&
    event.key !== " " &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey
  );
}

type KeyboardAction = (() => void) | undefined;

function runKeyboardAction(event: KeyboardEvent, action: KeyboardAction): void {
  if (action) {
    event.preventDefault();
    action();
  }
}

/** The keys that work alike on the trigger and in the search field. */
function getListKeyAction(
  key: string,
  controls: Pick<
    MiniAppSelectMenuKeyControls,
    "closeAndFocusTrigger" | "commitSelection" | "moveHighlight"
  >,
): KeyboardAction {
  switch (key) {
    case "ArrowDown":
      return () => controls.moveHighlight(1);
    case "ArrowUp":
      return () => controls.moveHighlight(-1);
    case "Enter":
      return controls.commitSelection;
    case "Escape":
      return controls.closeAndFocusTrigger;
    default:
      return undefined;
  }
}

function getTriggerKeyAction(
  event: KeyboardEvent<HTMLButtonElement>,
  controls: MiniAppSelectMenuKeyControls,
): KeyboardAction {
  const { key } = event;
  const { highlightEdge, open, openList, optionCount, searchable } = controls;
  if (key === "Enter" || key === " ") {
    return open ? controls.commitSelection : () => openList();
  }
  if (key === "Home" && optionCount > 0) {
    return () => highlightEdge("start");
  }
  if (key === "End" && optionCount > 0) {
    return () => highlightEdge("end");
  }
  if (key === "Escape" && !open) {
    return undefined;
  }
  if (searchable && !open && isPrintableTypeaheadKey(event)) {
    return () => openList(key);
  }
  return getListKeyAction(key, controls);
}

export function handleSelectMenuKeyDown(
  event: KeyboardEvent<HTMLButtonElement>,
  controls: MiniAppSelectMenuKeyControls,
): void {
  runKeyboardAction(event, getTriggerKeyAction(event, controls));
}

function focusVisibleSearchInput(input: HTMLInputElement): boolean {
  if (getComputedStyle(input).visibility === "hidden") {
    return false;
  }
  input.focus({ preventScroll: true });
  const end = input.value.length;
  if (end > 0) {
    input.setSelectionRange(end, end);
  }
  return document.activeElement === input;
}

/**
 * Portaled menus start with `visibility: hidden` for one measurement pass
 * before `Menu` removes it; observe `.menu`'s style attribute (with an
 * animation-frame fallback) so focus lands as soon as it becomes visible.
 */
export function observeSearchInputVisibility(
  input: HTMLInputElement,
): () => void {
  if (focusVisibleSearchInput(input)) {
    return () => undefined;
  }

  let disposed = false;
  let rafId: number | null = null;
  let observer: MutationObserver | null = null;

  const cleanup = () => {
    disposed = true;
    observer?.disconnect();
    observer = null;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  const tryFocus = () => {
    if (!disposed && focusVisibleSearchInput(input)) {
      cleanup();
    }
  };

  const menuHost = input.closest<HTMLElement>(".menu");
  if (menuHost && typeof MutationObserver !== "undefined") {
    observer = new MutationObserver(tryFocus);
    observer.observe(menuHost, {
      attributeFilter: ["style"],
      attributes: true,
    });
  }
  rafId = requestAnimationFrame(tryFocus);

  return cleanup;
}

export function handleSearchInputKeyDown(
  event: KeyboardEvent<HTMLInputElement>,
  controls: Parameters<typeof getListKeyAction>[1],
): void {
  runKeyboardAction(event, getListKeyAction(event.key, controls));
}
