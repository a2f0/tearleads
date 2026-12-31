import { useCallback, useMemo } from "react";
import { useLog } from "../../../providers/logging/LogProvider";
import { useImportRosterIdentityLink } from "../directory/useImportRosterIdentityLink";
import { useOrgManagerDisableRosterUser } from "../directory/useOrgManagerDisableRosterUser";
import { useOrgManagerRosterTwoFactor } from "../directory/useOrgManagerRosterTwoFactor";
import { useOrgManagerMembershipMutations } from "../groups/useOrgManagerMembershipMutations";
import { groupSignedName } from "../labels";
import type { OrgManagerMutationsParams } from "./orgManagerMutationsTypes";
import { useOrgManagerGroupMutations } from "./useOrgManagerGroupMutations";
import { useOrgManagerRevokeGrant } from "./useOrgManagerRevokeGrant";

export function useOrgManagerMutations(params: OrgManagerMutationsParams) {
  const { orgManagerActions } = params;
  const { logError } = useLog();
  const operationScope = useMemo(
    () => orgManagerActions.captureOperationScope(),
    [orgManagerActions.captureOperationScope],
  );
  const isOperationActive = useCallback(
    (organizationId: string) =>
      operationScope?.organizationId === organizationId &&
      orgManagerActions.isOperationScopeActive(operationScope),
    [operationScope, orgManagerActions],
  );

  const shared = { ...params, isOperationActive, logError };
  const { createGroup, deleteGroup } = useOrgManagerGroupMutations(shared);
  const importRosterUser = useImportRosterIdentityLink(shared);
  const { addUser, removeMember } = useOrgManagerMembershipMutations({
    ...shared,
    // A group without a readable signed name cannot be acted on by name.
    selectedGroupName: groupSignedName(
      params.groups.find((group) => group.groupId === params.selectedGroupId),
    ),
  });
  const disableRosterUser = useOrgManagerDisableRosterUser(shared);
  const setRosterTwoFactorRequired = useOrgManagerRosterTwoFactor(shared);
  const revokeGrant = useOrgManagerRevokeGrant({
    ...shared,
    currentUserId: params.appData.auth.userId,
    organizationId: params.appData.auth.organizationId,
  });

  return {
    addUser,
    createGroup,
    deleteGroup,
    disableRosterUser,
    importRosterUser,
    removeMember,
    revokeGrant,
    setRosterTwoFactorRequired,
  };
}
