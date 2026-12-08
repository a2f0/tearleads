import type { RosterProfileNames } from "@tearleads/app-domain/stores/org-manager/profileDocuments";
import type {
  OrganizationContainerGrant,
  OrganizationDirectory,
  OrganizationUserDetail,
} from "@tearleads/client-sdk";
import type { OrgManagerGrantRouteRef } from "../routes";
import {
  type DirectoryContextMenuHandler,
  DirectoryListSection,
  DirectoryTable,
  type RosterUserContextMenuHandler,
} from "./DirectoryTable";
import { ImportRosterUserDialog } from "./ImportRosterUserDialog";
import type { RosterTwoFactorRequirement } from "./RosterTwoFactorRow";
import { UserDetailView } from "./UserDetailView";

export function DirectoryView({
  canImportRosterUser,
  closeImportUserDialog,
  canUpdateSelectedRosterEntry,
  canRevokeGrants,
  detail,
  directory,
  error,
  importRosterUser,
  importUserIdDraft,
  isImportUserDialogOpen,
  loadingUserDetail,
  memberGroupId,
  organizationId,
  pending,
  mutating,
  openDirectoryContextMenu,
  openRosterUserContextMenu,
  openGrantRoute,
  openGroupRoute,
  profileDisplayNamesByUserId,
  revokeGrant,
  rosterProfileEditRequest,
  selectedUserId,
  selectUser,
  setSelectedProfileDisplayName,
  setImportUserIdDraft,
  syncSeatUserIds,
  twoFactorRequirement,
}: {
  canImportRosterUser: boolean;
  canUpdateSelectedRosterEntry: boolean;
  canRevokeGrants: boolean;
  closeImportUserDialog: () => void;
  detail: OrganizationUserDetail | null;
  directory: OrganizationDirectory | null;
  error: string | null;
  importRosterUser: (names: RosterProfileNames) => void;
  importUserIdDraft: string;
  isImportUserDialogOpen: boolean;
  loadingUserDetail: boolean;
  memberGroupId: string | null;
  organizationId: string;
  pending: boolean;
  mutating: boolean;
  openDirectoryContextMenu?: DirectoryContextMenuHandler | undefined;
  openRosterUserContextMenu?: RosterUserContextMenuHandler | undefined;
  openGrantRoute: (grantRef: OrgManagerGrantRouteRef) => void;
  openGroupRoute: (groupId: string) => void;
  profileDisplayNamesByUserId: ReadonlyMap<string, string>;
  revokeGrant: (grant: OrganizationContainerGrant) => void;
  rosterProfileEditRequest: { key: number; userId: string } | null;
  selectedUserId: string | null;
  selectUser: (userId: string | null) => void;
  setSelectedProfileDisplayName: (displayName: string | null) => void;
  setImportUserIdDraft: (userId: string) => void;
  syncSeatUserIds: ReadonlySet<string> | null;
  /** Set for an administrator, who may require two-factor of a member. */
  twoFactorRequirement: RosterTwoFactorRequirement | null;
}) {
  const importUserDialog = (
    <ImportRosterUserDialog
      canImportRosterUser={canImportRosterUser}
      closeImportUserDialog={closeImportUserDialog}
      error={error}
      importRosterUser={importRosterUser}
      importUserIdDraft={importUserIdDraft}
      isOpen={isImportUserDialogOpen}
      mutating={mutating}
      setImportUserIdDraft={setImportUserIdDraft}
    />
  );

  if (!directory) {
    return (
      <>
        <DirectoryTable directory={directory} pending={pending} />
        {importUserDialog}
      </>
    );
  }

  if (!selectedUserId) {
    return (
      <>
        <DirectoryListSection
          directory={directory}
          pending={pending}
          openDirectoryContextMenu={openDirectoryContextMenu}
          openRosterUserContextMenu={openRosterUserContextMenu}
          profileDisplayNamesByUserId={profileDisplayNamesByUserId}
          selectedUserId={selectedUserId}
          selectUser={selectUser}
          syncSeatUserIds={syncSeatUserIds}
        />
        {importUserDialog}
      </>
    );
  }

  return (
    <>
      <section className="org-manager-panel org-manager-profile-panel">
        <UserDetailView
          canEditRosterProfile={canUpdateSelectedRosterEntry}
          canRevokeGrants={canRevokeGrants}
          detail={detail}
          key={selectedUserId}
          memberGroupId={memberGroupId}
          pending={loadingUserDetail || pending}
          mutating={mutating}
          onRosterProfileDisplayNameChange={setSelectedProfileDisplayName}
          openGrantRoute={openGrantRoute}
          openGroupRoute={openGroupRoute}
          organizationId={organizationId}
          profileDisplayNamesByUserId={profileDisplayNamesByUserId}
          revokeGrant={revokeGrant}
          rosterProfileEditRequestKey={
            rosterProfileEditRequest?.userId === selectedUserId
              ? rosterProfileEditRequest.key
              : null
          }
          twoFactorRequirement={twoFactorRequirement}
          syncSeatAssigned={
            detail?.user.status === "active" && syncSeatUserIds !== null
              ? syncSeatUserIds.has(detail.user.userId)
              : null
          }
        />
      </section>
      {importUserDialog}
    </>
  );
}
