import { useCallback } from "react";
import type { useLog } from "../../../providers/logging/LogProvider";
import type { OrgManagerMutationsParams } from "./orgManagerMutationsTypes";
import { runScopedOrgMutation } from "./runScopedOrgMutation";

interface GroupMutationsInput extends OrgManagerMutationsParams {
  readonly isOperationActive: (organizationId: string) => boolean;
  readonly logError: ReturnType<typeof useLog>["logError"];
}

function useCreateGroupMutation(input: GroupMutationsInput) {
  const {
    appData,
    groupNameDraft,
    isOperationActive,
    keyCapabilities,
    logError,
    orgManagerActions,
    refreshDirectoryAndGroups,
    selectGroup,
    sendDialogEvent,
    setError,
    setMutating,
  } = input;
  const { canDecrypt, canSign } = keyCapabilities;

  return useCallback(async () => {
    if (
      !appData.auth.organizationId ||
      !appData.auth.userId ||
      !canSign ||
      !canDecrypt ||
      groupNameDraft.trim().length === 0
    ) {
      return;
    }
    const operationOrganizationId = appData.auth.organizationId;
    await runScopedOrgMutation({
      isOperationActive,
      logError,
      operationOrganizationId,
      run: async () => {
        const createdGroup = await orgManagerActions.createGroup(
          groupNameDraft.trim(),
        );
        if (!isOperationActive(operationOrganizationId)) {
          return;
        }
        sendDialogEvent({ dialog: "createGroup", type: "close" });
        await refreshDirectoryAndGroups({
          afterMutation: true,
          mutationResult: createdGroup,
        });
        if (!isOperationActive(operationOrganizationId)) {
          return;
        }
        selectGroup(createdGroup.groupId);
      },
      setError,
      setMutating,
    });
  }, [
    appData.auth.organizationId,
    appData.auth.userId,
    canDecrypt,
    canSign,
    groupNameDraft,
    isOperationActive,
    logError,
    orgManagerActions,
    refreshDirectoryAndGroups,
    selectGroup,
    sendDialogEvent,
    setError,
    setMutating,
  ]);
}

function useDeleteGroupMutation(input: GroupMutationsInput) {
  const {
    canDeleteGroup,
    groups,
    isOperationActive,
    logError,
    orgManagerActions,
    refreshDirectoryAndGroups,
    selectGroup,
    selectedGroupIdRef,
    setError,
    setGroupPolicyHistory,
    setMembers,
    setMutating,
  } = input;

  return useCallback(
    async (groupId: string) => {
      const targetGroup =
        groups.find((group) => group.groupId === groupId) ?? null;
      if (!targetGroup || !canDeleteGroup(targetGroup)) {
        return;
      }
      const operationOrganizationId = targetGroup.organizationId;
      await runScopedOrgMutation({
        isOperationActive,
        logError,
        operationOrganizationId,
        run: async () => {
          const wasSelectedGroup = selectedGroupIdRef.current === groupId;
          if (wasSelectedGroup) {
            selectGroup(null);
            setMembers(null);
            setGroupPolicyHistory(null);
          }

          await orgManagerActions.deleteGroup(groupId);
          if (!isOperationActive(operationOrganizationId)) {
            return;
          }
          await refreshDirectoryAndGroups({
            afterMutation: true,
            skipNextGroupDetailsEffect: true,
          });
        },
        setError,
        setMutating,
      });
    },
    [
      canDeleteGroup,
      groups,
      isOperationActive,
      logError,
      orgManagerActions,
      refreshDirectoryAndGroups,
      selectGroup,
      selectedGroupIdRef,
      setError,
      setGroupPolicyHistory,
      setMembers,
      setMutating,
    ],
  );
}

export function useOrgManagerGroupMutations(input: GroupMutationsInput) {
  const createGroup = useCreateGroupMutation(input);
  const deleteGroup = useDeleteGroupMutation(input);
  return { createGroup, deleteGroup };
}
