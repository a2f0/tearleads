import { useCallback, useEffect, useReducer, useState } from "react";
import type { ExplorerFolderState } from "../shared/ExplorerFolderStatus";
import {
  OPENING_EXPLORER_AUTO_FOCUS_STATE,
  transitionExplorerAutoFocus,
} from "./explorerAutoFocusMachine";

/**
 * Runs Explorer's one-shot detail auto-focus for the route on screen: the
 * search box of the folder Explorer opens on, then the list after each keyboard
 * subfolder drill-in. The route is folded in during render, so a view never
 * shows with a request that no longer applies to it. `openingFocus` is the
 * element that held focus as Explorer opened, which the search box may take
 * focus from.
 */
export function useExplorerDetailAutoFocus(params: {
  folderState: ExplorerFolderState;
  inContainerView: boolean;
  selectedId: string | null;
}) {
  const { folderState, inContainerView, selectedId } = params;
  const [state, dispatch] = useReducer(
    transitionExplorerAutoFocus,
    OPENING_EXPLORER_AUTO_FOCUS_STATE,
  );
  const [openingFocus] = useState(() =>
    typeof document === "undefined" ? null : document.activeElement,
  );
  const noFolderToShow =
    folderState === "empty" || folderState === "unavailable";
  const effective = transitionExplorerAutoFocus(state, {
    inContainerView,
    noFolderToShow,
    selectedId,
    type: "sync-route",
  });

  useEffect(() => {
    if (effective !== state) {
      dispatch({
        inContainerView,
        noFolderToShow,
        selectedId,
        type: "sync-route",
      });
    }
  }, [effective, inContainerView, noFolderToShow, selectedId, state]);

  const onKeyboardOpenContainer = useCallback(
    (targetId: string) => {
      dispatch({ originId: selectedId, targetId, type: "request" });
    },
    [selectedId],
  );
  const onAutoFocusListConsumed = useCallback(() => {
    dispatch({ target: "list", type: "consume" });
  }, []);
  const onAutoFocusSearchConsumed = useCallback(() => {
    dispatch({ target: "search", type: "consume" });
  }, []);

  return {
    onAutoFocusListConsumed,
    onAutoFocusSearchConsumed,
    onKeyboardOpenContainer,
    openingFocus,
    shouldAutoFocusList:
      effective.status === "ready" && selectedId === effective.targetId,
    shouldAutoFocusSearch:
      effective.status === "opening" && effective.targetId === selectedId,
  };
}
