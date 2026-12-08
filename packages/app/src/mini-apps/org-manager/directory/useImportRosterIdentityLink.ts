import type { RosterProfileNames } from "@tearleads/app-domain/stores/org-manager/profileDocuments";
import type { UserIdentities } from "@tearleads/client-sdk";
import { useCallback } from "react";
import { useIdentityLinks } from "../../../providers/identity-links/useIdentityLinks";
import { deriveOrgManagerCryptoCapabilities } from "../deriveOrgManagerState";
import { prepareRosterImport } from "../groups/orgManagerMutationOperations";
import type { OrgManagerMutationsParams } from "../hooks/orgManagerMutationsTypes";
import { runScopedOrgMutation } from "../hooks/runScopedOrgMutation";
import { seedImportedRosterProfile } from "./seedImportedRosterProfile";

type RosterIdentityLinkImport = Pick<
  OrgManagerMutationsParams,
  | "appData"
  | "canImportRosterUser"
  | "directory"
  | "importUserIdDraft"
  | "memberGroupId"
  | "orgManagerActions"
  | "refreshDirectoryAndGroups"
  | "refreshSelectedUserDetail"
  | "selectUser"
  | "sendDialogEvent"
  | "setOrgManagerView"
  | "setError"
  | "setMutating"
> & {
  isOperationActive: (organizationId: string) => boolean;
  logError: (message: string | Error, cause?: unknown) => void;
};

async function importRosterIdentityLink(
  input: RosterIdentityLinkImport,
  names: RosterProfileNames,
  verifyLink: UserIdentities["verifyLink"],
) {
  const {
    appData,
    canImportRosterUser,
    directory,
    importUserIdDraft,
    memberGroupId,
    orgManagerActions,
    refreshDirectoryAndGroups,
    refreshSelectedUserDetail,
    selectUser,
    sendDialogEvent,
    setOrgManagerView,
    setError,
    setMutating,
    isOperationActive,
    logError,
  } = input;
  const identityLink = importUserIdDraft.trim();
  const cryptoCapabilities = deriveOrgManagerCryptoCapabilities(appData.crypto);
  if (
    !canImportRosterUser ||
    !directory ||
    !memberGroupId ||
    identityLink.length === 0 ||
    !appData.auth.userId ||
    !cryptoCapabilities.hasSigningFingerprint ||
    !cryptoCapabilities.hasSigningKeyPair ||
    !cryptoCapabilities.hasEncapsulationKeyPair
  ) {
    return;
  }
  const operationOrganizationId = directory.organizationId;
  await runScopedOrgMutation({
    isOperationActive,
    logError,
    operationOrganizationId,
    run: async () => {
      const identity = await verifyLink(identityLink);
      if (!isOperationActive(operationOrganizationId)) return;
      const targetUserId = identity.userId;
      const targetUser = await prepareRosterImport({
        isOperationActive,
        memberGroupId,
        operationOrganizationId,
        orgManagerActions,
        setError,
        targetUserId,
      });
      if (!targetUser) {
        return;
      }

      await refreshDirectoryAndGroups({
        afterMutation: true,
        mutationResult: targetUser.mutationResult,
        skipNextGroupDetailsEffect: true,
      });
      if (!isOperationActive(operationOrganizationId)) {
        return;
      }
      const profileSeeded = await seedImportedRosterProfile({
        isOperationActive,
        names,
        operationOrganizationId,
        orgManagerActions,
        refreshDirectoryAndGroups,
        setError,
        userId: targetUser.userId,
      });
      if (!profileSeeded) {
        return;
      }
      sendDialogEvent({ dialog: "importUser", type: "close" });
      setOrgManagerView("directory");
      selectUser(targetUser.userId);
      await refreshSelectedUserDetail(targetUser.userId);
    },
    setError,
    setMutating,
  });
}

export function useImportRosterIdentityLink(input: RosterIdentityLinkImport) {
  const { verifyLink } = useIdentityLinks();
  const {
    appData,
    canImportRosterUser,
    directory,
    importUserIdDraft,
    isOperationActive,
    logError,
    memberGroupId,
    orgManagerActions,
    refreshDirectoryAndGroups,
    refreshSelectedUserDetail,
    selectUser,
    sendDialogEvent,
    setError,
    setMutating,
    setOrgManagerView,
  } = input;
  return useCallback(
    (names: RosterProfileNames) =>
      importRosterIdentityLink(
        {
          appData,
          canImportRosterUser,
          directory,
          importUserIdDraft,
          isOperationActive,
          logError,
          memberGroupId,
          orgManagerActions,
          refreshDirectoryAndGroups,
          refreshSelectedUserDetail,
          selectUser,
          sendDialogEvent,
          setError,
          setMutating,
          setOrgManagerView,
        },
        names,
        verifyLink,
      ),
    [
      appData,
      canImportRosterUser,
      directory,
      importUserIdDraft,
      isOperationActive,
      logError,
      memberGroupId,
      orgManagerActions,
      refreshDirectoryAndGroups,
      refreshSelectedUserDetail,
      selectUser,
      sendDialogEvent,
      setError,
      setMutating,
      setOrgManagerView,
      verifyLink,
    ],
  );
}
