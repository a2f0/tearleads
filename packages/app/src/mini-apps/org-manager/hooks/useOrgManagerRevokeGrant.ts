import type {
  OrganizationContainerGrant,
  OrganizationContainerGrants,
  OrganizationDirectory,
  OrganizationGroupContainers,
  OrganizationGroupSummary,
  OrganizationUserDetail,
} from "@tearleads/client-sdk";
import type { Dispatch, SetStateAction } from "react";
import { useCallback } from "react";
import { useLog } from "../../../providers/logging/LogProvider";
import type { useOrgManagerActions } from "../../../stores/org-manager/OrgManagerProvider";
import {
  removeRevokedGrantFromGrantState,
  removeRevokedGrantFromGroupContainers,
  removeRevokedGrantFromUserDetail,
} from "../grants/grantState";
import { formatRevokeGrantError } from "../grants/revokeGrantErrorMessage";
import { runScopedOrgMutation } from "./runScopedOrgMutation";

export function useOrgManagerRevokeGrant(input: {
  currentUserId: string | null;
  directory: OrganizationDirectory | null;
  groups: ReadonlyArray<OrganizationGroupSummary>;
  isOperationActive: (organizationId: string) => boolean;
  organizationId: string | null;
  orgManagerActions: ReturnType<typeof useOrgManagerActions>;
  profileDisplayNamesByUserId: ReadonlyMap<string, string>;
  setError: Dispatch<SetStateAction<string | null>>;
  setGrants: Dispatch<SetStateAction<OrganizationContainerGrants | null>>;
  setGroupContainers: Dispatch<
    SetStateAction<OrganizationGroupContainers | null>
  >;
  setMutating: Dispatch<SetStateAction<boolean>>;
  setUserDetail: Dispatch<SetStateAction<OrganizationUserDetail | null>>;
}) {
  const {
    currentUserId,
    directory,
    groups,
    isOperationActive,
    organizationId,
    orgManagerActions,
    profileDisplayNamesByUserId,
    setError,
    setGrants,
    setGroupContainers,
    setMutating,
    setUserDetail,
  } = input;
  const { logError } = useLog();

  return useCallback(
    async (grant: OrganizationContainerGrant) => {
      if (grant.isBuiltin || !organizationId) {
        return;
      }

      await runScopedOrgMutation({
        formatError: (error) =>
          formatRevokeGrantError(
            grant,
            {
              currentUserId,
              directory,
              groups,
              profileDisplayNamesByUserId,
            },
            error,
          ),
        isOperationActive,
        logError,
        operationOrganizationId: organizationId,
        run: async () => {
          await orgManagerActions.revokeGrant(grant);
          if (!isOperationActive(organizationId)) {
            return;
          }
          setGrants((current) =>
            removeRevokedGrantFromGrantState(current, grant),
          );
          setGroupContainers((current) =>
            removeRevokedGrantFromGroupContainers(current, grant),
          );
          setUserDetail((current) =>
            removeRevokedGrantFromUserDetail(current, grant),
          );
        },
        setError,
        setMutating,
      });
    },
    [
      currentUserId,
      directory,
      groups,
      isOperationActive,
      logError,
      organizationId,
      orgManagerActions,
      profileDisplayNamesByUserId,
      setError,
      setGrants,
      setGroupContainers,
      setMutating,
      setUserDetail,
    ],
  );
}
