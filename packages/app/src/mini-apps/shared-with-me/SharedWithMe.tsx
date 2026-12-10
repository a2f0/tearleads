import {
  useContextMenuState,
  useWindowRefreshMenuItem,
} from "@tearleads/windowing";
import { useCallback, useEffect } from "react";
import { FolderUserIcon } from "../../components/icons/themedIcons";
import {
  MiniAppRoot,
  MiniAppStatePanel,
  MiniAppStatus,
} from "../../components/mini-app/MiniAppLayout";
import { useAccountBootstrapProgress } from "../../identity/useAccountBootstrapProgress";
import { useMiniAppBusActions } from "../shared/bus/bus";
import { SharedWithMeContextMenu } from "./context-menu/SharedWithMeContextMenu";
import { useSharedWithMe } from "./hooks/useSharedWithMe";
import { SharedWithMeTable } from "./list/SharedWithMeTable";
import { resolveSharedWithMeSurfaceState } from "./model/sharedWithMeSurfaceState";
import "./SharedWithMe.css";

const EMPTY_ICON = <FolderUserIcon size={40} weight="light" />;

function RefreshErrorStatus({ message }: { readonly message: string | null }) {
  if (!message) return null;
  return (
    <MiniAppStatus role="alert" tone="error">
      {message}
    </MiniAppStatus>
  );
}

/**
 * Every folder this user can reach, with the organization it came from and
 * their permission on it, independent of which organization is the active
 * workspace. An organization with no folder listed yet still gets a row so its
 * sync and leave choices stay reachable.
 */
export function SharedWithMe() {
  const {
    cancelRefresh,
    isRefreshing,
    ready,
    refresh,
    refreshError,
    rows,
    syncChoices,
  } = useSharedWithMe();
  const { openMiniApp } = useMiniAppBusActions();
  const openFolder = useCallback(
    (folderId: string) =>
      openMiniApp({
        appId: "explorer",
        message: {
          appId: "explorer",
          containerId: folderId,
          type: "focus-container-contents",
        },
        pathSegments: ["items", folderId],
      }),
    [openMiniApp],
  );
  // The menu reads its row from the live list by key, so it reflects choices
  // that settle while it is open; a row that leaves the list takes it along.
  const { closeContextMenu, contextMenu, openContextMenu } =
    useContextMenuState<string>();
  const menuRow = contextMenu
    ? rows.find((row) => row.key === contextMenu.id)
    : undefined;
  const menuRowGone = contextMenu !== null && menuRow === undefined;
  useEffect(() => {
    if (menuRowGone) closeContextMenu();
  }, [closeContextMenu, menuRowGone]);

  const progress = useAccountBootstrapProgress();
  const surfaceState = resolveSharedWithMeSurfaceState({
    progress,
    ready,
    rowCount: rows.length,
  });

  useWindowRefreshMenuItem({
    disabled:
      !ready ||
      Boolean(surfaceState?.busy) ||
      syncChoices.changingOrganizationId !== null ||
      isRefreshing,
    onCancel: cancelRefresh,
    onRefresh: refresh,
    priority: 100,
    refreshing: isRefreshing,
  });

  if (surfaceState) {
    return (
      <MiniAppRoot className="shared-with-me">
        {surfaceState.busy ? null : (
          <RefreshErrorStatus message={refreshError} />
        )}
        <MiniAppStatePanel
          busy={surfaceState.busy}
          description={surfaceState.description}
          icon={EMPTY_ICON}
          title={surfaceState.title}
        />
      </MiniAppRoot>
    );
  }

  return (
    <MiniAppRoot className="shared-with-me">
      <RefreshErrorStatus message={refreshError} />
      {syncChoices.error ? (
        <MiniAppStatus role="alert" tone="error">
          {syncChoices.error}
        </MiniAppStatus>
      ) : null}
      <SharedWithMeTable
        changingOrganizationId={syncChoices.changingOrganizationId}
        contextRowKey={menuRow?.key ?? null}
        onOpenFolder={openFolder}
        onRowContextMenu={openContextMenu}
        rows={rows}
      />
      {contextMenu && menuRow ? (
        <SharedWithMeContextMenu
          onClose={closeContextMenu}
          onOpenFolder={openFolder}
          position={contextMenu.position}
          row={menuRow}
          syncChoices={syncChoices}
        />
      ) : null}
    </MiniAppRoot>
  );
}
