import { AccountBootstrapLoadingPanel } from "../../../components/identity/AccountBootstrapLoadingPanel";
import { MiniAppStatePanel } from "../../../components/mini-app/MiniAppLayout";

export type ExplorerFolderState =
  | "loading"
  | "syncing"
  | "offline"
  | "unavailable"
  | "empty"
  | "available";

/**
 * What the folder pane shows when no folder is selected. Online, it is
 * `syncing` while a listing or refresh is in flight or structural sync is
 * still working (it pulls a folder's details once the listing finds it), so
 * a restore or a first sync does not ask the user to refresh while folders
 * are still arriving. Offline it is `offline`: coming back online starts the
 * reconnect's catch-up, so there is nothing for the user to do. Otherwise
 * known folders without names are `unavailable`.
 */
export function resolveExplorerFolderState(input: {
  count: number;
  knownCount: number;
  online: boolean;
  ready: boolean;
  /** Explorer is listing folders: a hydration or a refresh is in flight. */
  refreshing: boolean;
  startupPending: boolean;
  /** Structural sync is still working (`hasActiveStructuralSync`). */
  syncActive: boolean;
}): ExplorerFolderState {
  if (input.count > 0) return "available";
  if (!input.ready || input.startupPending) return "loading";
  if (!input.online) return "offline";
  if (input.refreshing || input.syncActive) return "syncing";
  return input.knownCount > 0 ? "unavailable" : "empty";
}

export function ExplorerFolderStatus({
  state,
}: {
  state: ExplorerFolderState;
}) {
  switch (state) {
    case "loading":
      return (
        <AccountBootstrapLoadingPanel
          title="Loading your workspace"
          description="Opening your saved folders on this device."
        />
      );
    case "syncing":
      return (
        <MiniAppStatePanel
          busy
          title="Syncing folders"
          description="Checking for folders you can access."
        />
      );
    case "offline":
      return (
        <MiniAppStatePanel
          title="You’re offline"
          description="Your folders load automatically when this device is back online."
        />
      );
    case "unavailable":
      return (
        <MiniAppStatePanel
          title="Folder details unavailable"
          description="Refresh Explorer to try loading folder names again."
        />
      );
    case "empty":
      return (
        <MiniAppStatePanel
          title="No folders on this device"
          description="Refresh Explorer to check for folders you can access."
        />
      );
    case "available":
      return (
        <MiniAppStatePanel
          title="Select a folder"
          description="Choose a folder to see its contents."
        />
      );
  }
}
