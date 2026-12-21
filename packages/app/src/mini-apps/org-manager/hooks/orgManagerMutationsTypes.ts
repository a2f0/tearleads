import type {
  OrganizationContainerGrants,
  OrganizationDirectory,
  OrganizationGroupContainers,
  OrganizationGroupMembers,
  OrganizationGroupPolicyHistory,
  OrganizationGroupSummary,
  OrganizationUserDetail,
} from "@tearleads/client-sdk";
import type { Dispatch, SetStateAction } from "react";
import type { UserKeyCapabilities } from "../../../providers/engine/useUserKeyCapabilities";
import type { useTearleadsRuntime } from "../../../providers/sdk/TearleadsProvider";
import type { useOrgManagerActions } from "../../../stores/org-manager/OrgManagerProvider";
import type { OrgManagerDialogsEvent } from "../model/orgManagerDialogsMachine";
import type { useOrgManagerRefreshers } from "../refreshers/useOrgManagerRefreshers";
import type { OrgManagerView } from "../routes";

type Refreshers = ReturnType<typeof useOrgManagerRefreshers>;

export interface OrgManagerMutationsParams {
  addUserId: string;
  appData: ReturnType<typeof useTearleadsRuntime>;
  canDeleteGroup: (group: OrganizationGroupSummary) => boolean;
  canDisableRosterUsers: boolean;
  canImportRosterUser: boolean;
  directory: OrganizationDirectory | null;
  groupNameDraft: string;
  groups: ReadonlyArray<OrganizationGroupSummary>;
  importUserIdDraft: string;
  invalidateSelectedGroupDetails: Refreshers["invalidateSelectedGroupDetails"];
  keyCapabilities: UserKeyCapabilities;
  memberGroupId: string | null;
  members: OrganizationGroupMembers | null;
  openGroupRoute: (groupId: string) => void;
  orgManagerActions: ReturnType<typeof useOrgManagerActions>;
  profileDisplayNamesByUserId: ReadonlyMap<string, string>;
  refreshDirectoryAndGroups: Refreshers["refreshDirectoryAndGroups"];
  refreshSelectedGroupDetails: Refreshers["refreshSelectedGroupDetails"];
  refreshSelectedUserDetail: Refreshers["refreshSelectedUserDetail"];
  selectGroup: (groupId: string | null) => void;
  selectUser: (userId: string | null) => void;
  selectedGroupId: string | null;
  selectedGroupIdRef: { current: string | null };
  selectedGroupIsAdminsGroup: boolean;
  selectedGroupIsMembersGroup: boolean;
  selectedUserIdRef: { current: string | null };
  sendDialogEvent: Dispatch<OrgManagerDialogsEvent>;
  setAddUserId: Dispatch<SetStateAction<string>>;
  setError: Dispatch<SetStateAction<string | null>>;
  setGrants: Dispatch<SetStateAction<OrganizationContainerGrants | null>>;
  setGroupContainers: Dispatch<
    SetStateAction<OrganizationGroupContainers | null>
  >;
  setGroupPolicyHistory: Dispatch<
    SetStateAction<OrganizationGroupPolicyHistory | null>
  >;
  setMembers: Dispatch<SetStateAction<OrganizationGroupMembers | null>>;
  setMutating: Dispatch<SetStateAction<boolean>>;
  setOrgManagerView: (nextView: OrgManagerView) => void;
  setUserDetail: Dispatch<SetStateAction<OrganizationUserDetail | null>>;
}
