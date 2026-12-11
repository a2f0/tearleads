import type { Tearleads } from "@tearleads/client-sdk";
import { useEffect, useRef, useState } from "react";
import {
  releaseHeldOrganizationReadModelHint,
  subscribeOrganizationReadModelRealtime,
} from "../../../providers/sdk/organizationReadModelRealtime";
import { useOrgManagerEngineSliceState } from "../../../stores/org-manager/OrgManagerProvider";
import type {
  DirectoryRefreshOptions,
  DirectoryRefreshResult,
} from "../refresh";
import {
  type DirectoryCatchUpState,
  initialDirectoryCatchUp,
  transitionDirectoryCatchUp,
} from "./directoryCatchUpMachine";

interface OrgManagerDirectorySyncInput {
  readonly canLoadAuthenticatedOrgData: boolean;
  readonly organizationId: string | null;
  readonly mutating: boolean;
  readonly online: boolean;
  readonly refreshDirectoryAndGroups: (
    options?: DirectoryRefreshOptions,
  ) => Promise<DirectoryRefreshResult>;
  readonly scopeKey: string;
  readonly tearleads: Tearleads;
}

function useOrgManagerEngineRefreshEffect(input: {
  readonly canLoadAuthenticatedOrgData: boolean;
  readonly mutating: boolean;
  readonly refreshDirectoryAndGroupsRef: {
    readonly current: (
      options?: DirectoryRefreshOptions,
    ) => Promise<DirectoryRefreshResult>;
  };
}): void {
  const engineSlice = useOrgManagerEngineSliceState();
  const engineRevision =
    engineSlice?.status === "ready" ? engineSlice.revision : null;
  const lastEngineRevisionRef = useRef<number | null>(null);

  useEffect(() => {
    if (engineRevision === null) {
      lastEngineRevisionRef.current = null;
      return;
    }
    const previous = lastEngineRevisionRef.current;
    if (previous === null) {
      lastEngineRevisionRef.current = engineRevision;
      return;
    }
    if (previous === engineRevision) {
      return;
    }
    // Hold the pending revision while a mutation is in flight so settling
    // triggers one catch-up refresh instead of dropping the invalidation.
    if (input.mutating || !input.canLoadAuthenticatedOrgData) {
      return;
    }
    lastEngineRevisionRef.current = engineRevision;
    void input.refreshDirectoryAndGroupsRef.current({
      clearError: true,
      localOnly: true,
      manageLoading: false,
    });
  }, [
    engineRevision,
    input.canLoadAuthenticatedOrgData,
    input.mutating,
    input.refreshDirectoryAndGroupsRef,
  ]);
}

/**
 * Immediate local load plus demand-scoped background reconciliation. Returns
 * whether the roster's catch-up is still outstanding: until it settles, an
 * empty local projection means "still syncing", not "never synced".
 */
export function useOrgManagerDirectorySync(
  input: OrgManagerDirectorySyncInput,
): boolean {
  const mutatingRef = useRef(input.mutating);
  const refreshDirectoryAndGroupsRef = useRef(input.refreshDirectoryAndGroups);
  mutatingRef.current = input.mutating;
  refreshDirectoryAndGroupsRef.current = input.refreshDirectoryAndGroups;
  useOrgManagerEngineRefreshEffect({
    canLoadAuthenticatedOrgData: input.canLoadAuthenticatedOrgData,
    mutating: input.mutating,
    refreshDirectoryAndGroupsRef,
  });
  const catchUpKey =
    input.canLoadAuthenticatedOrgData && input.online && input.organizationId
      ? input.scopeKey
      : null;
  const [storedCatchUp, setCatchUp] = useState<DirectoryCatchUpState>(() =>
    initialDirectoryCatchUp(catchUpKey),
  );
  // Apply a changed key during render, so the first frame of a new
  // subscription already reads as awaiting its catch-up.
  const catchUp = transitionDirectoryCatchUp(storedCatchUp, {
    type: "demand",
    key: catchUpKey,
  });
  if (catchUp !== storedCatchUp) {
    setCatchUp(catchUp);
  }

  useEffect(() => {
    void refreshDirectoryAndGroupsRef.current({
      localOnly: true,
      manageLoading: false,
    });
  }, [input.scopeKey]);

  useEffect(() => {
    if (
      !input.canLoadAuthenticatedOrgData ||
      !input.online ||
      !input.organizationId
    ) {
      return;
    }
    return subscribeOrganizationReadModelRealtime(
      input.tearleads,
      input.organizationId,
      () =>
        refreshDirectoryAndGroupsRef.current({
          clearError: true,
          localOnly: true,
          manageLoading: false,
        }),
      {
        isMutationActive: () => mutatingRef.current,
        onCatchUpSettled: () =>
          setCatchUp((current) =>
            transitionDirectoryCatchUp(current, {
              type: "settle",
              key: input.scopeKey,
            }),
          ),
      },
    );
  }, [
    input.canLoadAuthenticatedOrgData,
    input.online,
    input.organizationId,
    input.scopeKey,
    input.tearleads,
  ]);

  useEffect(() => {
    if (input.mutating || !input.organizationId) {
      return;
    }
    releaseHeldOrganizationReadModelHint(input.tearleads, input.organizationId);
  }, [input.mutating, input.organizationId, input.tearleads]);

  return catchUp.status === "awaiting";
}
