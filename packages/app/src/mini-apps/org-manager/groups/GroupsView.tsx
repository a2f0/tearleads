import type {
  OrganizationDirectory,
  OrganizationDirectoryUser,
  OrganizationGroupMembers,
  OrganizationGroupPolicyHistory,
  OrganizationGroupSummary,
} from "@tearleads/client-sdk";
import { useContextMenuState } from "@tearleads/windowing";
import type { NamedGrant, NamedGrants } from "../grants/namedGrants";
import type {
  OpenPolicyVersion,
  SelectOrgManagerTab,
} from "../hooks/useOrgManagerRoute";
import type { OrgManagerGrantRouteRef, OrgManagerGroupTab } from "../routes";
import { CreateGroupDialog } from "./CreateGroupDialog";
import { DeleteGroupConfirmationDialog } from "./DeleteGroupConfirmationDialog";
import { GroupContextMenu } from "./GroupContextMenu";
import { GroupDetailSection } from "./GroupDetailSection";
import { GroupListSection } from "./GroupTable";
import { useGroupDeletionConfirmation } from "./useGroupDeletionConfirmation";

interface GroupsViewProps {
  addUser: () => void | Promise<void>;
  addUserId: string;
  addableUsers: ReadonlyArray<OrganizationDirectoryUser>;
  canCreateGroup: boolean;
  canDeleteGroup: (group: OrganizationGroupSummary) => boolean;
  canMutateSelectedGroup: boolean;
  canRevokeGrants: boolean;
  closeCreateGroupDialog: () => void;
  createGroup: () => void;
  deleteGroup: (groupId: string) => Promise<void>;
  directory: OrganizationDirectory | null;
  error: string | null;
  grants: NamedGrants | null;
  grantsPending: boolean;
  groupNameDraft: string;
  groupPolicyHistory: OrganizationGroupPolicyHistory | null;
  loadMoreGroupHistory?: (() => Promise<void>) | undefined;
  groups: ReadonlyArray<OrganizationGroupSummary>;
  groupsPending: boolean;
  isCreateGroupDialogOpen: boolean;
  memberGroupId: string | null;
  members: OrganizationGroupMembers | null;
  memberUserIds: ReadonlySet<string>;
  mutating: boolean;
  pending: boolean;
  openCreateGroupDialog: () => void;
  openGrantRoute: (grantRef: OrgManagerGrantRouteRef) => void;
  openPolicyVersion: OpenPolicyVersion;
  openRosterUser: (userId: string) => void;
  policyStateHash: string | null;
  profileDisplayNamesByUserId: ReadonlyMap<string, string>;
  removeMember: (userId: string) => void | Promise<void>;
  revokeGrant: (grant: NamedGrant) => void;
  selectedGroup: OrganizationGroupSummary | null;
  selectedGroupId: string | null;
  selectGroup: (groupId: string | null) => void;
  selectTab: SelectOrgManagerTab;
  setAddUserId: (userId: string) => void;
  setGroupNameDraft: (groupName: string) => void;
  tab: OrgManagerGroupTab;
  userId: string | null;
}

export function GroupsView(props: GroupsViewProps) {
  const {
    canCreateGroup,
    canDeleteGroup,
    closeCreateGroupDialog,
    createGroup,
    deleteGroup,
    error,
    groupNameDraft,
    groups,
    groupsPending,
    isCreateGroupDialogOpen,
    mutating,
    openCreateGroupDialog,
    selectedGroup,
    selectedGroupId,
    selectGroup,
    setGroupNameDraft,
    ...detailProps
  } = props;
  const { closeContextMenu, contextMenu, openContextMenu } =
    useContextMenuState<string | null>();
  const deletion = useGroupDeletionConfirmation({
    canDeleteGroup,
    deleteGroup,
    groups,
    mutating,
  });
  const contextMenuGroup =
    groups.find((group) => group.groupId === contextMenu?.id) ?? null;

  return (
    <>
      {selectedGroup ? (
        <GroupDetailSection
          {...detailProps}
          mutating={mutating}
          openGroupContextMenu={openContextMenu}
          selectedGroup={selectedGroup}
        />
      ) : (
        <GroupListSection
          groups={groups}
          openGroupContextMenu={openContextMenu}
          pending={groupsPending}
          selectedGroupId={selectedGroupId}
          selectGroup={selectGroup}
        />
      )}
      <GroupContextMenu
        canCreateGroup={canCreateGroup}
        canDeleteGroup={canDeleteGroup}
        closeContextMenu={closeContextMenu}
        requestDeleteGroup={deletion.request}
        group={contextMenuGroup}
        mutating={mutating}
        openCreateGroupDialog={openCreateGroupDialog}
        position={contextMenu?.position ?? null}
      />
      <CreateGroupDialog
        canCreateGroup={canCreateGroup}
        closeCreateGroupDialog={closeCreateGroupDialog}
        createGroup={createGroup}
        error={error}
        groupNameDraft={groupNameDraft}
        isOpen={isCreateGroupDialogOpen}
        mutating={mutating}
        setGroupNameDraft={setGroupNameDraft}
      />
      <DeleteGroupConfirmationDialog
        deleting={deletion.deleting}
        disabled={deletion.disabled}
        group={deletion.group}
        onCancel={deletion.cancel}
        onConfirm={deletion.confirm}
      />
    </>
  );
}
