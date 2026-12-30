import type {
  OrganizationDirectory,
  OrganizationDirectoryUser,
} from "@tearleads/client-sdk";
import { useCallback, useRef, useState } from "react";
import type { OpenMiniAppRequest } from "../../types";
import type { OrgManagerContextMenuState } from "../context-menu/OrgManagerContextMenu";
import { canDisableRosterUser } from "../permissions";

interface OrgManagerRosterActionsInput {
  authUserId: string | null;
  canDisableRosterUsers: boolean;
  contextMenu: OrgManagerContextMenuState | null;
  directory: OrganizationDirectory | null;
  openMiniApp: (request: OpenMiniAppRequest) => void;
  selectUser: (userId: string | null) => void;
  selectedRosterUser: Pick<OrganizationDirectoryUser, "userId"> | null;
}

function contextMenuRosterUserId(
  contextMenu: OrgManagerContextMenuState | null,
) {
  return typeof contextMenu?.id === "object" &&
    contextMenu.id.kind === "directory-user"
    ? contextMenu.id.userId
    : null;
}

/** A user whose detail opens in editing, until it has started doing so. */
function useRosterProfileEditRequest() {
  const [rosterProfileEditRequest, setRosterProfileEditRequest] = useState<{
    key: number;
    userId: string;
  } | null>(null);
  const rosterProfileEditRequestKeyRef = useRef(0);

  const clearRosterProfileEditRequest = useCallback(() => {
    setRosterProfileEditRequest(null);
  }, []);

  const requestRosterProfileEdit = useCallback((userId: string) => {
    const nextKey = rosterProfileEditRequestKeyRef.current + 1;
    rosterProfileEditRequestKeyRef.current = nextKey;
    setRosterProfileEditRequest({ key: nextKey, userId });
  }, []);

  return {
    clearRosterProfileEditRequest,
    requestRosterProfileEdit,
    rosterProfileEditRequest,
  };
}

function useRosterActionPermissions(
  input: Pick<
    OrgManagerRosterActionsInput,
    | "authUserId"
    | "canDisableRosterUsers"
    | "contextMenu"
    | "directory"
    | "selectedRosterUser"
  >,
) {
  const {
    authUserId,
    canDisableRosterUsers,
    contextMenu,
    directory,
    selectedRosterUser,
  } = input;
  // Roster Profiles is an independent root with Admins: admin and
  // Members: read, so only Admins hold write access to roster profile docs.
  const canUpdateRosterUser = useCallback(
    (_userId: string) => Boolean(directory?.currentUser.isOrgAdmin),
    [directory?.currentUser.isOrgAdmin],
  );
  const contextMenuUserId = contextMenuRosterUserId(contextMenu);
  const contextMenuUser =
    directory?.users.find(
      (directoryUser) => directoryUser.userId === contextMenuUserId,
    ) ?? null;

  return {
    canDisableContextMenuRosterUser: Boolean(
      contextMenuUserId &&
        canDisableRosterUser({
          authUserId,
          canDisableRosterUsers,
          targetUser: contextMenuUser,
        }),
    ),
    contextMenuRosterUserAskedToLeave: Boolean(
      contextMenuUser?.status === "active" && contextMenuUser.leaveRequest,
    ),
    canEditContextMenuRosterUser: Boolean(
      contextMenuUserId &&
        directory?.users.some((user) => user.userId === contextMenuUserId) &&
        canUpdateRosterUser(contextMenuUserId),
    ),
    canUpdateRosterUser,
    canUpdateSelectedRosterEntry: Boolean(
      selectedRosterUser && canUpdateRosterUser(selectedRosterUser.userId),
    ),
  };
}

export function useOrgManagerRosterActions(
  input: OrgManagerRosterActionsInput,
) {
  const {
    authUserId,
    canDisableRosterUsers,
    contextMenu,
    directory,
    openMiniApp,
    selectUser,
    selectedRosterUser,
  } = input;
  const {
    clearRosterProfileEditRequest,
    requestRosterProfileEdit,
    rosterProfileEditRequest,
  } = useRosterProfileEditRequest();
  const {
    canDisableContextMenuRosterUser,
    canEditContextMenuRosterUser,
    canUpdateRosterUser,
    canUpdateSelectedRosterEntry,
    contextMenuRosterUserAskedToLeave,
  } = useRosterActionPermissions({
    authUserId,
    canDisableRosterUsers,
    contextMenu,
    directory,
    selectedRosterUser,
  });

  const openRosterUserForEditing = useCallback(
    (userId: string) => {
      if (!canUpdateRosterUser(userId)) {
        return;
      }

      selectUser(userId);
      requestRosterProfileEdit(userId);
    },
    [canUpdateRosterUser, requestRosterProfileEdit, selectUser],
  );

  const importRosterUserIntoContacts = useCallback(
    (userId: string) => {
      // Import immediately rather than opening the import dialog: switch to
      // Contacts (landing on its default route) and let it create + select the
      // contact from the message below.
      openMiniApp({
        appId: "contacts",
        message: {
          appId: "contacts",
          type: "import-contact",
          userId,
        },
      });
    },
    [openMiniApp],
  );

  return {
    canDisableContextMenuRosterUser,
    canEditContextMenuRosterUser,
    canUpdateSelectedRosterEntry,
    contextMenuRosterUserAskedToLeave,
    canUpdateRosterUser,
    clearRosterProfileEditRequest,
    importRosterUserIntoContacts,
    openRosterUserForEditing,
    rosterProfileEditRequest,
  };
}
