import { useCallback, useMemo, useReducer } from "react";
import type { OrgManagerView } from "../routes";
import {
  CLOSED_ORG_MANAGER_DIALOGS,
  type OrgManagerDialog,
  orgManagerDialogDraft,
  transitionOrgManagerDialogs,
} from "./orgManagerDialogsMachine";

/** The section each dialog opens over, with nothing open in it. */
const DIALOG_VIEWS = {
  createGroup: "groups",
  importUser: "directory",
} as const;

/**
 * The create-group and import-user dialogs (`orgManagerDialogsMachine`).
 * Each opens only when allowed and refuses to close while a mutation runs;
 * mutations and scope resets send their own events through
 * `sendDialogEvent`.
 */
export function useOrgManagerDialogs(params: {
  canCreateGroup: boolean;
  canImportRosterUser: boolean;
  mutating: boolean;
  setError: (error: string | null) => void;
  setView: (view: OrgManagerView) => void;
}) {
  const { canCreateGroup, canImportRosterUser, mutating, setError, setView } =
    params;
  const [dialogs, sendDialogEvent] = useReducer(
    transitionOrgManagerDialogs,
    CLOSED_ORG_MANAGER_DIALOGS,
  );
  const openActions = useMemo(() => {
    const opener = (dialog: OrgManagerDialog, allowed: boolean) => () => {
      if (allowed) {
        setError(null);
        setView(DIALOG_VIEWS[dialog]);
        sendDialogEvent({ dialog, type: "open" });
      }
    };
    return {
      openCreateGroupDialog: opener("createGroup", canCreateGroup),
      openImportUserDialog: opener("importUser", canImportRosterUser),
    };
  }, [canCreateGroup, canImportRosterUser, setError, setView]);
  const closeActions = useMemo(() => {
    const closer = (dialog: OrgManagerDialog) => () => {
      if (!mutating) {
        setError(null);
        sendDialogEvent({ dialog, type: "close" });
      }
    };
    return {
      closeCreateGroupDialog: closer("createGroup"),
      closeImportUserDialog: closer("importUser"),
    };
  }, [mutating, setError]);
  const setGroupNameDraft = useCallback((draft: string) => {
    sendDialogEvent({ dialog: "createGroup", draft, type: "editDraft" });
  }, []);
  const setImportUserIdDraft = useCallback((draft: string) => {
    sendDialogEvent({ dialog: "importUser", draft, type: "editDraft" });
  }, []);
  return {
    ...closeActions,
    ...openActions,
    groupNameDraft: orgManagerDialogDraft(dialogs, "createGroup"),
    importUserIdDraft: orgManagerDialogDraft(dialogs, "importUser"),
    isCreateGroupDialogOpen: dialogs.status === "createGroup",
    isImportUserDialogOpen: dialogs.status === "importUser",
    sendDialogEvent,
    setGroupNameDraft,
    setImportUserIdDraft,
  };
}
