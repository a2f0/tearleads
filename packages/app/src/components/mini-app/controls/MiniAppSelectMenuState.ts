import {
  type Dispatch,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useReducer,
  useRef,
} from "react";
import {
  getNextOptionIndex,
  getOptionElementId,
  getOptionIndex,
  handleSearchInputKeyDown,
  handleSelectMenuKeyDown,
  INITIAL_SELECT_MENU_STATE,
  type MiniAppSelectMenuEvent,
  resolveHighlightMeta,
  transitionMiniAppSelectMenuState,
} from "./miniAppSelectMenuMachine";
import { filterSelectMenuOptions } from "./miniAppSelectMenuSearch";

export { getOptionElementId };

export interface MiniAppSelectMenuOption {
  icon?: ReactNode;
  id: string;
  label: string;
  /** Extra option-only copy; omitted from the closed trigger. */
  secondaryLabel?: string | undefined;
  /** Visible trigger copy when it should differ from the option label. */
  triggerLabel?: string | undefined;
}

interface MiniAppSelectMenuControllerParams {
  disabled: boolean;
  /**
   * Whether the menu has a footer action. When true, the trigger stays openable
   * even with no options so the footer (e.g. a "New…" action) stays reachable.
   */
  hasFooter: boolean;
  onChange: (value: string) => void;
  options: ReadonlyArray<MiniAppSelectMenuOption>;
  portalRef: RefObject<HTMLDivElement | null>;
  /**
   * Report picking the already-selected option as a change. Off by default,
   * like a native <select>; the table sort menu turns it on to reverse the
   * direction of the active column.
   */
  reportReselect: boolean;
  searchable: boolean;
  selectRef: RefObject<HTMLButtonElement | null>;
  value: string;
}

export interface MiniAppSelectMenuController {
  activeDescendant: string | undefined;
  close: () => void;
  highlightTerms: ReadonlyArray<string>;
  highlightedId: string;
  listboxId: string;
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
  onSearchInputKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  open: boolean;
  openList: (initialSearchQuery?: string) => void;
  rootRef: RefObject<HTMLDivElement | null>;
  searchQuery: string;
  selectOption: (option: MiniAppSelectMenuOption) => void;
  selectedOption: MiniAppSelectMenuOption | undefined;
  setHighlightedId: (value: string) => void;
  setSearchQuery: (query: string) => void;
  visibleOptions: ReadonlyArray<MiniAppSelectMenuOption>;
}

function isNodeOutsideSelectMenu(
  target: EventTarget | null,
  root: HTMLDivElement | null,
  portal: HTMLDivElement | null,
): boolean {
  return (
    !(target instanceof Node) ||
    (!root?.contains(target) && !portal?.contains(target))
  );
}

function useSelectMenuDismissal(params: {
  close: () => void;
  open: boolean;
  portalRef: RefObject<HTMLDivElement | null>;
  rootRef: RefObject<HTMLDivElement | null>;
}) {
  const { close, open, portalRef, rootRef } = params;
  useEffect(() => {
    const root = rootRef.current;
    if (!open || !root) {
      return;
    }

    function handleMouseDown(event: MouseEvent) {
      if (
        isNodeOutsideSelectMenu(
          event.target,
          rootRef.current,
          portalRef.current,
        )
      ) {
        close();
      }
    }

    function handleFocusOut(event: FocusEvent) {
      if (
        isNodeOutsideSelectMenu(event.relatedTarget, root, portalRef.current)
      ) {
        close();
      }
    }

    const portal = portalRef.current;
    const observePortal = portal !== null && !root.contains(portal);
    document.addEventListener("mousedown", handleMouseDown);
    root.addEventListener("focusout", handleFocusOut);
    if (observePortal) {
      portal.addEventListener("focusout", handleFocusOut);
    }
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
      root.removeEventListener("focusout", handleFocusOut);
      if (observePortal) {
        portal.removeEventListener("focusout", handleFocusOut);
      }
    };
  }, [close, open, portalRef, rootRef]);
}

function useSelectMenuOpenActions(params: {
  disabled: boolean;
  dispatch: Dispatch<MiniAppSelectMenuEvent>;
  hasFooter: boolean;
  onChange: (value: string) => void;
  options: ReadonlyArray<MiniAppSelectMenuOption>;
  reportReselect: boolean;
  searchable: boolean;
  selectRef: RefObject<HTMLButtonElement | null>;
  selectedOptionId: string | undefined;
}) {
  const {
    disabled,
    dispatch,
    hasFooter,
    onChange,
    options,
    reportReselect,
    searchable,
    selectedOptionId,
    selectRef,
  } = params;

  const close = useCallback(() => dispatch({ type: "close" }), [dispatch]);
  const closeAndFocusTrigger = useCallback(() => {
    dispatch({ type: "close" });
    selectRef.current?.focus();
  }, [dispatch, selectRef]);

  const openList = useCallback(
    (initialSearchQuery?: string) => {
      if (disabled || (options.length === 0 && !hasFooter)) {
        return;
      }
      const query = searchable ? (initialSearchQuery ?? "") : "";
      const initialHighlight =
        query.trim().length > 0
          ? (filterSelectMenuOptions(options, query).options[0]?.id ?? "")
          : (selectedOptionId ?? options[0]?.id ?? "");
      dispatch({
        highlightedId: initialHighlight,
        searchQuery: query,
        type: "open",
      });
    },
    [disabled, dispatch, hasFooter, options, searchable, selectedOptionId],
  );

  const setSearchQuery = useCallback(
    (nextQuery: string) => {
      const nextHighlight =
        nextQuery.trim().length > 0
          ? (filterSelectMenuOptions(options, nextQuery).options[0]?.id ?? "")
          : (selectedOptionId ?? options[0]?.id ?? "");
      dispatch({
        highlightedId: nextHighlight,
        searchQuery: nextQuery,
        type: "set-search-query",
      });
    },
    [dispatch, options, selectedOptionId],
  );

  const selectOption = useCallback(
    (option: MiniAppSelectMenuOption) => {
      // Like a native <select>, re-choosing the current option is not a
      // change: close without reporting it, so no consumer issues a no-op
      // write for a pick that changed nothing — unless it asked to hear it.
      if (reportReselect || option.id !== selectedOptionId) {
        onChange(option.id);
      }
      dispatch({ type: "close" });
      selectRef.current?.focus();
    },
    [dispatch, onChange, reportReselect, selectedOptionId, selectRef],
  );

  return {
    close,
    closeAndFocusTrigger,
    openList,
    selectOption,
    setSearchQuery,
  };
}

function useSelectMenuNavigationActions(params: {
  disabled: boolean;
  dispatch: Dispatch<MiniAppSelectMenuEvent>;
  hasFooter: boolean;
  highlightedId: string;
  open: boolean;
  options: ReadonlyArray<MiniAppSelectMenuOption>;
  selectOption: (option: MiniAppSelectMenuOption) => void;
  value: string;
  visibleOptions: ReadonlyArray<MiniAppSelectMenuOption>;
}) {
  const {
    disabled,
    dispatch,
    hasFooter,
    highlightedId,
    open,
    options,
    selectOption,
    value,
    visibleOptions,
  } = params;

  const setHighlightedId = useCallback(
    (nextId: string) => dispatch({ highlightedId: nextId, type: "highlight" }),
    [dispatch],
  );

  const moveHighlight = useCallback(
    (direction: -1 | 1) => {
      const list = open ? visibleOptions : options;
      const nextIndex = getNextOptionIndex({
        currentId:
          open && getOptionIndex(list, highlightedId) >= 0
            ? highlightedId
            : value,
        direction,
        options: list,
      });
      const nextId = nextIndex >= 0 ? (list[nextIndex]?.id ?? "") : "";
      if (open) {
        dispatch({ highlightedId: nextId, type: "highlight" });
      } else if (!disabled && (options.length > 0 || hasFooter)) {
        dispatch({ highlightedId: nextId, type: "open" });
      }
    },
    [
      disabled,
      dispatch,
      hasFooter,
      highlightedId,
      open,
      options,
      value,
      visibleOptions,
    ],
  );

  const highlightEdge = useCallback(
    (edge: "end" | "start") => {
      const list = open ? visibleOptions : options;
      const nextId =
        edge === "start" ? (list[0]?.id ?? "") : (list.at(-1)?.id ?? "");
      if (open) {
        dispatch({ highlightedId: nextId, type: "highlight" });
      } else if (!disabled && (options.length > 0 || hasFooter)) {
        dispatch({ highlightedId: nextId, type: "open" });
      }
    },
    [disabled, dispatch, hasFooter, open, options, visibleOptions],
  );

  const commitSelection = useCallback(() => {
    const highlighted =
      visibleOptions[getOptionIndex(visibleOptions, highlightedId)];
    const option = highlighted ?? visibleOptions[0];
    if (option) {
      selectOption(option);
    }
  }, [highlightedId, selectOption, visibleOptions]);

  return { commitSelection, highlightEdge, moveHighlight, setHighlightedId };
}

function useSelectMenuKeyHandlers(params: {
  closeAndFocusTrigger: () => void;
  commitSelection: () => void;
  highlightEdge: (edge: "end" | "start") => void;
  moveHighlight: (direction: -1 | 1) => void;
  open: boolean;
  openList: (initialSearchQuery?: string) => void;
  optionCount: number;
  searchable: boolean;
}) {
  const {
    closeAndFocusTrigger,
    commitSelection,
    highlightEdge,
    moveHighlight,
    open,
    openList,
    optionCount,
    searchable,
  } = params;

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>) =>
      handleSelectMenuKeyDown(event, {
        closeAndFocusTrigger,
        commitSelection,
        highlightEdge,
        moveHighlight,
        open,
        openList,
        optionCount,
        searchable,
      }),
    [
      closeAndFocusTrigger,
      commitSelection,
      highlightEdge,
      moveHighlight,
      open,
      openList,
      optionCount,
      searchable,
    ],
  );

  const onSearchInputKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) =>
      handleSearchInputKeyDown(event, {
        closeAndFocusTrigger,
        commitSelection,
        moveHighlight,
      }),
    [closeAndFocusTrigger, commitSelection, moveHighlight],
  );

  return { onKeyDown, onSearchInputKeyDown };
}

function useFilteredSelectMenuState(params: {
  listboxId: string;
  options: ReadonlyArray<MiniAppSelectMenuOption>;
  searchable: boolean;
  value: string;
}) {
  const { listboxId, options, searchable, value } = params;
  const [menuState, dispatch] = useReducer(
    transitionMiniAppSelectMenuState,
    INITIAL_SELECT_MENU_STATE,
  );
  const open = menuState.status === "open";
  const searchQuery = open ? menuState.searchQuery : "";
  const selectedOption = useMemo(
    () => options.find((option) => option.id === value),
    [options, value],
  );
  const filtered = useMemo(
    () =>
      searchable && open
        ? filterSelectMenuOptions(options, searchQuery)
        : { options, terms: [] },
    [open, options, searchQuery, searchable],
  );
  const { activeDescendant, highlightedId } = resolveHighlightMeta({
    listboxId,
    open,
    rawHighlightedId: open ? menuState.highlightedId : value,
    visibleOptions: filtered.options,
  });

  return {
    activeDescendant,
    dispatch,
    highlightTerms: filtered.terms,
    highlightedId,
    open,
    searchQuery,
    selectedOption,
    visibleOptions: filtered.options,
  };
}

export function useMiniAppSelectMenuController(
  params: MiniAppSelectMenuControllerParams,
): MiniAppSelectMenuController {
  const {
    disabled,
    hasFooter,
    onChange,
    options,
    portalRef,
    reportReselect,
    searchable,
    selectRef,
    value,
  } = params;
  const listboxId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const state = useFilteredSelectMenuState({
    listboxId,
    options,
    searchable,
    value,
  });
  const openActions = useSelectMenuOpenActions({
    disabled,
    dispatch: state.dispatch,
    hasFooter,
    onChange,
    options,
    reportReselect,
    searchable,
    selectRef,
    selectedOptionId: state.selectedOption?.id,
  });
  const navActions = useSelectMenuNavigationActions({
    disabled,
    dispatch: state.dispatch,
    hasFooter,
    highlightedId: state.highlightedId,
    open: state.open,
    options,
    selectOption: openActions.selectOption,
    value,
    visibleOptions: state.visibleOptions,
  });
  const keyHandlers = useSelectMenuKeyHandlers({
    closeAndFocusTrigger: openActions.closeAndFocusTrigger,
    commitSelection: navActions.commitSelection,
    highlightEdge: navActions.highlightEdge,
    moveHighlight: navActions.moveHighlight,
    open: state.open,
    openList: openActions.openList,
    optionCount: state.visibleOptions.length,
    searchable,
  });

  useSelectMenuDismissal({
    close: openActions.close,
    open: state.open,
    portalRef,
    rootRef,
  });

  return {
    activeDescendant: state.activeDescendant,
    close: openActions.close,
    highlightTerms: state.highlightTerms,
    highlightedId: state.highlightedId,
    listboxId,
    onKeyDown: keyHandlers.onKeyDown,
    onSearchInputKeyDown: keyHandlers.onSearchInputKeyDown,
    open: state.open,
    openList: openActions.openList,
    rootRef,
    searchQuery: state.searchQuery,
    selectOption: openActions.selectOption,
    selectedOption: state.selectedOption,
    setHighlightedId: navActions.setHighlightedId,
    setSearchQuery: openActions.setSearchQuery,
    visibleOptions: state.visibleOptions,
  };
}
