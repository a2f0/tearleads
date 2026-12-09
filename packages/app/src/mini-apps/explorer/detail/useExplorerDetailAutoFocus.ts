import { useMiniAppRouteSegments } from "@tearleads/windowing";
import { useCallback, useEffect, useMemo, useReducer, useState } from "react";
import {
  useHasPendingMiniAppMessage,
  useOptionalMiniAppMessage,
} from "../../shared/bus/bus";
import type { MiniAppId } from "../../types";
import type { ExplorerMiniAppMessage } from "../messages";
import { parseExplorerRouteSegments } from "../routes";
import type { ExplorerFolderState } from "../shared/ExplorerFolderStatus";
import {
  OPENING_EXPLORER_AUTO_FOCUS_STATE,
  transitionExplorerAutoFocus,
} from "./explorerAutoFocusMachine";

function isFocusContainerContentsMessage(
  message: ExplorerMiniAppMessage,
): boolean {
  return message.type === "focus-container-contents";
}

function readActiveElement(): Element | null {
  return typeof document === "undefined" ? null : document.activeElement;
}

function useExplorerRouteTargetId(): string | null | undefined {
  const appRoute = useMiniAppRouteSegments("explorer" satisfies MiniAppId);
  return useMemo(() => {
    if (!appRoute.isRouted) {
      return undefined;
    }
    const parsed = parseExplorerRouteSegments(appRoute.pathSegments);
    return parsed.route.view === "selection"
      ? (parsed.selectedId ?? null)
      : null;
  }, [appRoute.isRouted, appRoute.pathSegments]);
}

/**
 * Runs Explorer's one-shot detail auto-focus for the route on screen: the
 * search box of the folder Explorer opens on, and the item list after opening a
 * folder from the content pane (by mouse or keyboard) or from another mini-app
 * over the bus. The route is folded in during render, so a view never shows
 * with a request that no longer applies to it.
 */
export function useExplorerDetailAutoFocus(params: {
  folderState: ExplorerFolderState;
  inContainerView: boolean;
  selectedId: string | null;
}) {
  const { folderState, inContainerView, selectedId } = params;
  const routeTargetId = useExplorerRouteTargetId();
  const hasPendingExternalFocus = useHasPendingMiniAppMessage(
    "explorer",
    isFocusContainerContentsMessage,
  );
  const [state, dispatch] = useReducer(
    transitionExplorerAutoFocus,
    OPENING_EXPLORER_AUTO_FOCUS_STATE,
  );
  const [openingFocus] = useState<Element | null>(readActiveElement);
  const [listOriginFocus, setListOriginFocus] = useState<Element | null>(null);
  const noFolderToShow =
    folderState === "empty" || folderState === "unavailable";
  const effective = transitionExplorerAutoFocus(state, {
    inContainerView,
    noFolderToShow,
    routeTargetId,
    selectedId,
    type: "sync-route",
  });

  useEffect(() => {
    if (effective !== state) {
      dispatch({
        inContainerView,
        noFolderToShow,
        routeTargetId,
        selectedId,
        type: "sync-route",
      });
    }
  }, [
    effective,
    inContainerView,
    noFolderToShow,
    routeTargetId,
    selectedId,
    state,
  ]);

  useEffect(() => {
    if (
      listOriginFocus !== null &&
      effective.status !== "awaiting-target" &&
      effective.status !== "ready"
    ) {
      setListOriginFocus(null);
    }
  }, [effective.status, listOriginFocus]);

  const handleBusMessage = useCallback((message: ExplorerMiniAppMessage) => {
    if (message.type !== "focus-container-contents") {
      return;
    }
    setListOriginFocus(readActiveElement());
    dispatch({ targetId: message.containerId, type: "request-external" });
  }, []);

  useOptionalMiniAppMessage("explorer", handleBusMessage);

  const onOpenContainer = useCallback(
    (targetId: string) => {
      setListOriginFocus(readActiveElement());
      dispatch({ originId: selectedId, targetId, type: "request" });
    },
    [selectedId],
  );
  const onAutoFocusListConsumed = useCallback(() => {
    setListOriginFocus(null);
    dispatch({ target: "list", type: "consume" });
  }, []);
  const onAutoFocusSearchConsumed = useCallback(() => {
    dispatch({ target: "search", type: "consume" });
  }, []);

  return {
    listAutoFocusOriginFocus:
      effective.status === "ready" ? listOriginFocus : null,
    onAutoFocusListConsumed,
    onAutoFocusSearchConsumed,
    onOpenContainer,
    openingFocus,
    shouldAutoFocusList:
      effective.status === "ready" && selectedId === effective.targetId,
    shouldAutoFocusSearch:
      !hasPendingExternalFocus &&
      effective.status === "opening" &&
      effective.targetId === selectedId,
  };
}
