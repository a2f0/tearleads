import {
  type ContainerNode,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { useState } from "react";
import {
  type IdentityLinkResolver,
  IdentityLinkResolverContext,
} from "../../../providers/identity-links/IdentityLinkResolverProvider";
import { FavoritesStorageProvider } from "../../../stores/favorites/FavoritesProvider";
import type { ExplorerContextMenuModel } from "../hooks/explorerPanelStateTypes";
import type {
  ExplorerContainerContextMenuVariant,
  ExplorerContextMenuState,
} from "./ExplorerContextMenu";
import { ExplorerContextMenuLayer } from "./ExplorerContextMenuLayer";

export const rootNode: ContainerNode = {
  id: "root-container",
  kind: "container",
  name: "/",
  organizationId: "org-1",
  parentId: null,
  syncState: syncedContainerDocumentObjectSyncState,
};

export function ExplorerContextMenuLayerHarness(params: {
  canCreateChildContextMenuNode?: boolean;
  canCreateContactContextMenuNode?: boolean;
  canCreateStructuredDocumentContextMenuNode?: boolean;
  canDeleteSelectedDocument?: boolean;
  canDownloadSelectedDocument?: boolean;
  canEditContextMenuContact?: boolean;
  editContact?: (localId: string, containerId: string) => void;
  canEmptyTrashContextMenuNode?: boolean;
  canMoveToTrashContextMenuNode?: boolean;
  canPurgeContextMenuNode?: boolean;
  canPurgeSelectedDocument?: boolean;
  canUploadToContextMenuNode?: boolean;
  containerContextMenuVariant?: ExplorerContainerContextMenuVariant;
  contextMenu?: ExplorerContextMenuState | null;
  contextMenuContactUserId?: string | null;
  identityLinks?: Readonly<Record<string, string>>;
  deleteDocument?: (localId: string, containerId: string) => Promise<unknown>;
  downloadDocument?: (localId: string) => void;
  favoritesScopeId?: string;
  triggerUpload?: (containerId: string) => void;
  moveContainerToTrash?: (containerId: string) => Promise<unknown>;
  openContainerInfoRoute?: (containerId: string) => void;
  openEmptyTrashModal?: (containerId: string) => void;
  openNewContactDocument?: (containerId: string) => void;
  openNewStructuredDocumentRoute?: (containerId: string) => void;
  openPurgeModal?: (containerId: string) => void;
  openSearchInContainer?: (containerId: string) => void;
  purgeDocument?: (localId: string, containerId: string) => Promise<unknown>;
}) {
  const [contextMenu, setContextMenu] =
    useState<ExplorerContextMenuState | null>(
      params.contextMenu ?? {
        id: { kind: "container", containerId: rootNode.id },
        position: { x: 12, y: 34 },
      },
    );
  const links = params.identityLinks;
  const [resolver] = useState<IdentityLinkResolver>(() => ({
    createLinkFor: async (userId) => links?.[userId] ?? null,
    isCurrent: () => true,
  }));
  const contextMenuState: ExplorerContextMenuModel = {
    canCreateChildContextMenuNode: params.canCreateChildContextMenuNode ?? true,
    canCreateContactContextMenuNode:
      params.canCreateContactContextMenuNode ?? true,
    canCreateStructuredDocumentContextMenuNode:
      params.canCreateStructuredDocumentContextMenuNode ?? true,
    canEmptyTrashContextMenuNode: params.canEmptyTrashContextMenuNode ?? false,
    canMoveToTrashContextMenuNode:
      params.canMoveToTrashContextMenuNode ?? false,
    canMoveContextMenuNode: false,
    canPurgeContextMenuNode: params.canPurgeContextMenuNode ?? false,
    canRenameContextMenuNode: false,
    canUploadToContextMenuNode: params.canUploadToContextMenuNode ?? true,
    closeContextMenu: () => setContextMenu(null),
    containerContextMenuVariant:
      params.containerContextMenuVariant ?? "default",
    contextMenu,
    handleContainerContextMenu: () => {},
    handleDocumentContextMenu: () => {},
    handleItemContextMenu: () => {},
  };

  return (
    <FavoritesStorageProvider
      scopeId={params.favoritesScopeId ?? "explorer-context-menu-test"}
    >
      <IdentityLinkResolverContext.Provider value={resolver}>
        <ExplorerContextMenuLayer
          canEditContextMenuContact={params.canEditContextMenuContact ?? false}
          editContact={params.editContact ?? (() => {})}
          canDeleteSelectedDocument={params.canDeleteSelectedDocument ?? false}
          canDownloadSelectedDocument={
            params.canDownloadSelectedDocument ?? false
          }
          canLinkSelectedDocument={false}
          canMoveSelectedDocument={false}
          canPurgeSelectedDocument={params.canPurgeSelectedDocument ?? false}
          contextMenuContactUserId={params.contextMenuContactUserId ?? null}
          contextMenuState={contextMenuState}
          deleteDocument={params.deleteDocument ?? (async () => null)}
          downloadDocument={params.downloadDocument ?? (() => {})}
          moveContainerToTrash={
            params.moveContainerToTrash ?? (async () => null)
          }
          openContainerInfoRoute={params.openContainerInfoRoute ?? (() => {})}
          openCreateChildModal={() => {}}
          openDocumentInfoRoute={() => {}}
          openEmptyTrashModal={params.openEmptyTrashModal ?? (() => {})}
          openLinkDocumentModal={() => {}}
          openMoveDocumentModal={() => {}}
          openMoveModal={() => {}}
          openNewContactDocument={params.openNewContactDocument ?? (() => {})}
          openNewStructuredDocumentRoute={
            params.openNewStructuredDocumentRoute ?? (() => {})
          }
          openPurgeModal={params.openPurgeModal ?? (() => {})}
          openRenameModal={() => {}}
          openSearchInContainer={params.openSearchInContainer ?? (() => {})}
          purgeDocument={params.purgeDocument ?? (async () => null)}
          triggerUpload={params.triggerUpload ?? (() => {})}
        />
      </IdentityLinkResolverContext.Provider>
    </FavoritesStorageProvider>
  );
}
