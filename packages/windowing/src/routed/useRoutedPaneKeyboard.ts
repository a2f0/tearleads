import {
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
} from "react";
import { handlePaneNavigationKeyDown } from "../keyboard/paneNavigation";
import {
  findVisibleNavRail,
  findVisiblePane,
  focusPaneTarget,
  isModalOrMenuTarget,
} from "../keyboard/paneTargets";
import {
  useLauncherNavigationActions,
  useLauncherNavigationState,
} from "../launcher/LauncherNavigationProvider";
import { useWindowBackActionValue } from "../window/WindowMenuContext";
import {
  INITIAL_ROUTED_PANE_PENDING_FOCUS,
  type PendingFocusAction,
  type RoutedPanePendingFocusEvent,
  type RoutedPanePendingFocusState,
  resolvePendingFocusAction,
  transitionRoutedPanePendingFocus,
} from "./routedPaneFocusMachine";

const COARSE_POINTER_QUERY = "(pointer: coarse)";
const RAIL_SWITCH_SETTLE_MS = 0;
const HISTORY_STEP_SETTLE_MS = 500;
const OPEN_OVERLAY_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [role="menu"], .menu, .routed-pane-sheet[data-open="true"]';

function isCoarsePointer(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(COARSE_POINTER_QUERY).matches
  );
}

function isBodyLevelTarget(doc: Document, target: EventTarget | null): boolean {
  return (
    target === null || target === doc.body || target === doc.documentElement
  );
}

function shouldHandleBodyHistoryKey(
  event: KeyboardEvent,
  surface: HTMLElement | null,
): surface is HTMLElement {
  if (
    !surface ||
    surface.hidden ||
    event.defaultPrevented ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    event.repeat
  ) {
    return false;
  }
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
    return false;
  }
  const doc = surface.ownerDocument;
  return (
    isBodyLevelTarget(doc, event.target) &&
    isBodyLevelTarget(doc, doc.activeElement) &&
    doc.querySelector(OPEN_OVERLAY_SELECTOR) === null &&
    doc.querySelectorAll(".routed-pane:not([hidden])").length === 1
  );
}

function applyPendingPaneFocus(
  surface: HTMLElement,
  action: Exclude<PendingFocusAction, "none">,
): void {
  const content = findVisiblePane(surface, "content");
  if (!content) {
    return;
  }
  const active = surface.ownerDocument.activeElement;
  if (
    active instanceof HTMLElement &&
    (surface.contains(active) || isModalOrMenuTarget(active))
  ) {
    return;
  }
  if (action === "rail-switch") {
    const navRail = findVisibleNavRail(surface);
    if (!navRail) {
      return;
    }
    focusPaneTarget(isCoarsePointer() ? navRail : content);
    return;
  }
  if (isCoarsePointer()) {
    content.focus();
  } else {
    focusPaneTarget(content);
  }
}

function useBodyHistoryKeyDown(params: {
  canGoBack: boolean;
  canGoForward: boolean;
  surfaceRef: RefObject<HTMLElement | null>;
  triggerBack: () => void;
  triggerForward: () => void;
}): void {
  const { canGoBack, canGoForward, surfaceRef, triggerBack, triggerForward } =
    params;

  useEffect(() => {
    const handleBodyHistoryKeyDown = (event: KeyboardEvent) => {
      if (!shouldHandleBodyHistoryKey(event, surfaceRef.current)) {
        return;
      }
      if (event.key === "ArrowLeft" && canGoBack) {
        event.preventDefault();
        triggerBack();
      } else if (event.key === "ArrowRight" && canGoForward) {
        event.preventDefault();
        triggerForward();
      }
    };
    window.addEventListener("keydown", handleBodyHistoryKeyDown);
    return () =>
      window.removeEventListener("keydown", handleBodyHistoryKeyDown);
  }, [canGoBack, canGoForward, surfaceRef, triggerBack, triggerForward]);
}

export interface RoutedPanePendingFocusController {
  consumeForRoute: (activeAppId: string) => PendingFocusAction;
  reset: () => void;
  scheduleHistoryStep: () => void;
  scheduleRailSwitch: (appId: string) => void;
}

/**
 * Owns the post-navigation focus state machine in the outer {@link RoutedPane}
 * so pending rail switches and Back/Forward history steps survive the
 * `key={activeAppId}` subtree remount and cancel timers cleanly on unmount.
 */
export function useRoutedPanePendingFocus(): RoutedPanePendingFocusController {
  const stateRef = useRef<RoutedPanePendingFocusState>(
    INITIAL_ROUTED_PANE_PENDING_FOCUS,
  );
  const tokenRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const dispatch = useCallback((event: RoutedPanePendingFocusEvent) => {
    stateRef.current = transitionRoutedPanePendingFocus(
      stateRef.current,
      event,
    );
  }, []);

  const controller = useMemo<RoutedPanePendingFocusController>(() => {
    const armExpiry = (token: number, delayMs: number) => {
      clearTimer();
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        dispatch({ token, type: "expired" });
      }, delayMs);
    };

    return {
      consumeForRoute(activeAppId: string) {
        const action = resolvePendingFocusAction(stateRef.current, activeAppId);
        clearTimer();
        dispatch({ type: "route-settled" });
        return action;
      },
      reset() {
        clearTimer();
        dispatch({ type: "reset" });
      },
      scheduleHistoryStep() {
        tokenRef.current += 1;
        const token = tokenRef.current;
        dispatch({ token, type: "history-navigate" });
        armExpiry(token, HISTORY_STEP_SETTLE_MS);
      },
      scheduleRailSwitch(appId: string) {
        tokenRef.current += 1;
        const token = tokenRef.current;
        dispatch({ appId, token, type: "rail-navigate" });
        armExpiry(token, RAIL_SWITCH_SETTLE_MS);
      },
    };
  }, [clearTimer, dispatch]);

  useEffect(() => () => controller.reset(), [controller]);

  return controller;
}

/**
 * Keyboard navigation, Back/Forward history shortcuts, and post-navigation
 * focus handoff for {@link RoutedPane}.
 */
export function useRoutedPaneKeyboard(params: {
  activeAppId: string;
  closeDrawer: () => void;
  pendingFocus: RoutedPanePendingFocusController;
  surfaceRef: RefObject<HTMLElement | null>;
}) {
  const { activeAppId, closeDrawer, pendingFocus, surfaceRef } = params;
  const { history, route } = useLauncherNavigationState();
  const { goBack, goForward } = useLauncherNavigationActions();
  const backAction = useWindowBackActionValue();
  const routeKey = `${activeAppId}/${route.pathSegments.join("/")}`;
  const canGoBack = backAction ? !backAction.disabled : history.canGoBack;
  const canGoForward = history.canGoForward;

  const triggerBack = useCallback(() => {
    pendingFocus.scheduleHistoryStep();
    (backAction?.onClick ?? goBack)();
  }, [backAction, goBack, pendingFocus]);

  const triggerForward = useCallback(() => {
    pendingFocus.scheduleHistoryStep();
    goForward();
  }, [goForward, pendingFocus]);

  useEffect(() => {
    const action = pendingFocus.consumeForRoute(activeAppId);
    const surface = surfaceRef.current;
    if (action !== "none" && surface && !surface.hidden) {
      applyPendingPaneFocus(surface, action);
    }
  }, [activeAppId, pendingFocus, routeKey, surfaceRef]);

  useBodyHistoryKeyDown({
    canGoBack,
    canGoForward,
    surfaceRef,
    triggerBack,
    triggerForward,
  });

  const handleNavigateRail = useCallback(
    (targetAppId: string) => {
      closeDrawer();
      if (targetAppId === activeAppId) {
        pendingFocus.reset();
      } else {
        pendingFocus.scheduleRailSwitch(targetAppId);
      }
    },
    [activeAppId, closeDrawer, pendingFocus],
  );

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      handlePaneNavigationKeyDown(event, {
        canGoBack,
        canGoForward,
        onGoBack: triggerBack,
        onGoForward: triggerForward,
        root: surfaceRef.current,
      });
    },
    [canGoBack, canGoForward, surfaceRef, triggerBack, triggerForward],
  );

  return { handleKeyDown, handleNavigateRail };
}
