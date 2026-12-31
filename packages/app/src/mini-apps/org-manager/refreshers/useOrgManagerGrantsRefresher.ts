import type { OrganizationContainerGrants } from "@tearleads/client-sdk";
import type { Dispatch, SetStateAction } from "react";
import { useCallback } from "react";
import type { useOrgManagerActions } from "../../../stores/org-manager/OrgManagerProvider";
import type { useOrgManagerRequestGuard } from "../hooks/useOrgManagerRequestGuard";
import { ORG_MANAGER_LABELS } from "../labels";
import {
  type RefreshBehaviorOptions,
  runScopedRefresher,
  setUnknownError,
} from "../refresh";

interface OrgManagerGrantsRefresherInput {
  readonly beginRequest: ReturnType<typeof useOrgManagerRequestGuard>;
  readonly canLoadAuthenticatedOrgData: boolean;
  readonly markGrantsSettled: () => void;
  readonly orgManagerActions: ReturnType<typeof useOrgManagerActions>;
  readonly setError: Dispatch<SetStateAction<string | null>>;
  readonly setGrants: Dispatch<
    SetStateAction<OrganizationContainerGrants | null>
  >;
  readonly setLoading: Dispatch<SetStateAction<boolean>>;
}

export function useOrgManagerGrantsRefresher(
  input: OrgManagerGrantsRefresherInput,
) {
  const {
    beginRequest,
    canLoadAuthenticatedOrgData,
    markGrantsSettled,
    orgManagerActions,
    setError,
    setGrants,
    setLoading,
  } = input;

  return useCallback(
    (options: RefreshBehaviorOptions = {}) =>
      runScopedRefresher({
        apply: (nextGrants) => {
          if (nextGrants === null) {
            setGrants(null);
            setError(ORG_MANAGER_LABELS.failedLoadGrants);
            return;
          }

          setGrants(nextGrants);
        },
        beginRequest,
        load: canLoadAuthenticatedOrgData ? orgManagerActions.loadGrants : null,
        onError: (nextError) => {
          setGrants(null);
          setUnknownError(setError, nextError);
        },
        onSettled: markGrantsSettled,
        onUnavailable: () => setGrants(null),
        options,
        requestKind: "grants",
        setError,
        setLoading,
      }),
    [
      beginRequest,
      canLoadAuthenticatedOrgData,
      markGrantsSettled,
      orgManagerActions,
      setError,
      setGrants,
      setLoading,
    ],
  );
}
