import {
  type HTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
  useCallback,
} from "react";
import { handlePaneNavigationKeyDown } from "../keyboard/paneNavigation";
import { useWindowBackActionValue } from "./WindowMenuContext";
import { useWindowActions as useWindowStateActions } from "./WindowStateProvider";

// Handlers on the window root: its Back caret, raising it on any press inside,
// pane-level keyboard navigation, and keeping background context menus from
// opening under window-local ones.
export function useWindowRootHandlers(
  windowId: string,
  windowRef: RefObject<HTMLElement | null>,
  canGoBackHistory: boolean,
) {
  const { bringToFront, goBackRoute } = useWindowStateActions();
  const backAction = useWindowBackActionValue();
  const handleGoBack = useCallback(() => {
    goBackRoute(windowId);
  }, [windowId, goBackRoute]);
  const handleWindowPointerDown = useCallback(() => {
    bringToFront(windowId);
  }, [bringToFront, windowId]);
  const handleWindowKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      handlePaneNavigationKeyDown(event, {
        canGoBack: backAction ? !backAction.disabled : canGoBackHistory,
        onGoBack: backAction?.onClick ?? handleGoBack,
        root: windowRef.current,
      });
    },
    [backAction, canGoBackHistory, handleGoBack, windowRef],
  );
  const handleWindowContextMenu = useCallback((event: ReactMouseEvent) => {
    event.stopPropagation();
  }, []);
  const windowRootEventProps: Pick<
    HTMLAttributes<HTMLElement>,
    "onContextMenu" | "onKeyDown"
  > = {
    onContextMenu: handleWindowContextMenu,
    onKeyDown: handleWindowKeyDown,
  };

  return { handleGoBack, handleWindowPointerDown, windowRootEventProps };
}
