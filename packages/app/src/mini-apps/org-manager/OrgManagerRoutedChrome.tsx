import {
  useWindowTitleBarAction,
  useWindowToolbarReservation,
} from "@tearleads/windowing";
import { useMemo } from "react";
import {
  UserPlusIcon,
  UsersThreeIcon,
} from "../../components/icons/themedIcons";
import { useMiniAppDetailBackAction } from "../../components/mini-app/useMiniAppDetailBackAction";
import { ORG_MANAGER_LABELS } from "./labels";
import type { OrgManagerView } from "./routes";

const NEW_GROUP_TOOLBAR_ICON = <UsersThreeIcon aria-hidden size={18} />;
const IMPORT_USER_TOOLBAR_ICON = <UserPlusIcon aria-hidden size={18} />;

/**
 * Registers org-manager's window toolbar chrome. The title-bar actions are
 * contextual — "New Group" appears only on the groups route and "Import User"
 * only on the directory route (the roster surface where importing happens).
 * Every other route (grants, organization, usage, billing) carries no action, so
 * the reserved row renders blank rather than collapsing, matching explorer.
 *
 * It also owns the detail-level "Back" affordance for every drill-in surface
 * (roster user, group, grant, policy version) via
 * {@link useMiniAppDetailBackAction}, which surfaces the same registration in the
 * windowed toolbar and the compact routed app bar. The caller passes the way back
 * from the open detail, or null where the host's own history goes back (see
 * chromeOwnsRouteBackedDetailBack).
 *
 * These mirror the same-named File-menu items registered in {@link OrgManager};
 * the menu items stay global, the toolbar buttons are route-scoped.
 */
export function useOrgManagerRoutedChromeActions({
  canCreateGroup,
  canImportRosterUser,
  canLoadAuthenticatedOrgData,
  loading,
  mutating,
  onDetailBack,
  openCreateGroupDialog,
  openImportUserDialog,
  view,
}: {
  canCreateGroup: boolean;
  canImportRosterUser: boolean;
  canLoadAuthenticatedOrgData: boolean;
  loading: boolean;
  mutating: boolean;
  onDetailBack: (() => void) | null;
  openCreateGroupDialog: () => void;
  openImportUserDialog: () => void;
  view: OrgManagerView;
}) {
  // Reserve the toolbar row on every authenticated route, blank where the route
  // has no action. Gated on canLoadAuthenticatedOrgData so the pre-auth
  // "authenticate" hint (which OrgManager renders before its early return, with
  // no menu items either) does not carry a lone empty bar.
  useWindowToolbarReservation(canLoadAuthenticatedOrgData);

  const showNewGroup = canLoadAuthenticatedOrgData && view === "groups";
  const newGroupDisabled = !canCreateGroup || loading || mutating;
  const newGroupAction = useMemo(
    () =>
      showNewGroup
        ? {
            disabled: newGroupDisabled,
            icon: NEW_GROUP_TOOLBAR_ICON,
            id: "org-manager-new-group-toolbar",
            label: ORG_MANAGER_LABELS.newGroupAction,
            onClick: openCreateGroupDialog,
            priority: 100,
          }
        : null,
    [newGroupDisabled, openCreateGroupDialog, showNewGroup],
  );

  const showImportUser = canLoadAuthenticatedOrgData && view === "directory";
  const importUserDisabled = !canImportRosterUser || loading || mutating;
  const importUserAction = useMemo(
    () =>
      showImportUser
        ? {
            disabled: importUserDisabled,
            icon: IMPORT_USER_TOOLBAR_ICON,
            id: "org-manager-import-user-toolbar",
            label: ORG_MANAGER_LABELS.importUserAction,
            onClick: openImportUserDialog,
            priority: 100,
          }
        : null,
    [importUserDisabled, openImportUserDialog, showImportUser],
  );
  // A link can name a detail that nobody is signed in to see.
  const detailBackAction = useMemo(
    () =>
      canLoadAuthenticatedOrgData && onDetailBack
        ? { label: ORG_MANAGER_LABELS.back, onBack: onDetailBack }
        : null,
    [canLoadAuthenticatedOrgData, onDetailBack],
  );

  useMiniAppDetailBackAction(detailBackAction);
  useWindowTitleBarAction(newGroupAction);
  useWindowTitleBarAction(importUserAction);
}
