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
 * It also owns the detail-level "Back" affordance for all three drill-in
 * surfaces (roster user, group, grant) via {@link useMiniAppDetailBackAction},
 * which surfaces the same registration in the windowed toolbar and the compact
 * routed app bar. The three show-flags are mutually exclusive (each keyed to its
 * own view), so at most one registers. Group/grant selection is route-backed, so
 * their flags are gated to windowed mode by the caller (the routed app bar
 * already gives history back/forward there); roster selection is internal state,
 * so its flag is set in every mode.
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
  onBackFromGrantDetail,
  onBackFromGroupDetail,
  onBackFromRosterDetail,
  openCreateGroupDialog,
  openImportUserDialog,
  showGrantDetailBackAction,
  showGroupDetailBackAction,
  showRosterDetailBackAction,
  view,
}: {
  canCreateGroup: boolean;
  canImportRosterUser: boolean;
  canLoadAuthenticatedOrgData: boolean;
  loading: boolean;
  mutating: boolean;
  onBackFromGrantDetail: () => void;
  onBackFromGroupDetail: () => void;
  onBackFromRosterDetail: () => void;
  openCreateGroupDialog: () => void;
  openImportUserDialog: () => void;
  showGrantDetailBackAction: boolean;
  showGroupDetailBackAction: boolean;
  showRosterDetailBackAction: boolean;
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
  const rosterDetailBackAction = useMemo(
    () =>
      showRosterDetailBackAction
        ? { label: ORG_MANAGER_LABELS.back, onBack: onBackFromRosterDetail }
        : null,
    [onBackFromRosterDetail, showRosterDetailBackAction],
  );
  const groupDetailBackAction = useMemo(
    () =>
      showGroupDetailBackAction
        ? { label: ORG_MANAGER_LABELS.back, onBack: onBackFromGroupDetail }
        : null,
    [onBackFromGroupDetail, showGroupDetailBackAction],
  );
  const grantDetailBackAction = useMemo(
    () =>
      showGrantDetailBackAction
        ? { label: ORG_MANAGER_LABELS.back, onBack: onBackFromGrantDetail }
        : null,
    [onBackFromGrantDetail, showGrantDetailBackAction],
  );

  // The three detail surfaces are mutually exclusive (each keyed to its own view
  // by resolveOrgManagerDetailBackVisibility), so one coalesced registration is
  // sufficient — at most one candidate is ever non-null.
  useMiniAppDetailBackAction(
    rosterDetailBackAction ?? groupDetailBackAction ?? grantDetailBackAction,
  );
  useWindowTitleBarAction(newGroupAction);
  useWindowTitleBarAction(importUserAction);
}
