import type { Tearleads } from "@tearleads/client-sdk";
import {
  type Dispatch,
  type SetStateAction,
  useEffect,
  useRef,
  useState,
} from "react";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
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

interface DirectoryRefreshRef {
  readonly current: (
    options?: DirectoryRefreshOptions,
  ) => Promise<DirectoryRefreshResult>;
}

function useOrgManagerEngineRefreshEffect(input: {
  readonly canLoadAuthenticatedOrgData: boolean;
  readonly catchUpAwaiting: boolean;
  readonly mutating: boolean;
  readonly refreshDirectoryAndGroupsRef: DirectoryRefreshRef;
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
    // Hold the pending revision while a mutation or initial remote catch-up is
    // in flight so a `localOnly` pass never cancels the remote `syncReadModel`
    // request guard before the read model lands in SQLite.
    if (
      input.mutating ||
      input.catchUpAwaiting ||
      !input.canLoadAuthenticatedOrgData
    ) {
      return;
    }
    lastEngineRevisionRef.current = engineRevision;
    void input.refreshDirectoryAndGroupsRef.current({
      clearError: false,
      localOnly: true,
      manageLoading: false,
    });
  }, [
    engineRevision,
    input.canLoadAuthenticatedOrgData,
    input.catchUpAwaiting,
    input.mutating,
    input.refreshDirectoryAndGroupsRef,
  ]);
}

function useOrgManagerRemoteCatchUpEffect(input: {
  readonly canLoadAuthenticatedOrgData: boolean;
  readonly engineClient: ReturnType<typeof useIdentityEngineClient>;
  readonly mutatingRef: { readonly current: boolean };
  readonly online: boolean;
  readonly organizationId: string | null;
  readonly refreshDirectoryAndGroupsRef: DirectoryRefreshRef;
  readonly scopeKey: string;
  readonly setCatchUp: Dispatch<SetStateAction<DirectoryCatchUpState>>;
  readonly tearleads: Tearleads;
}): void {
  const {
    canLoadAuthenticatedOrgData,
    engineClient,
    mutatingRef,
    online,
    organizationId,
    refreshDirectoryAndGroupsRef,
    scopeKey,
    setCatchUp,
    tearleads,
  } = input;

  useEffect(() => {
    if (!canLoadAuthenticatedOrgData || !online || !organizationId) {
      return;
    }
    const settleCatchUp = () =>
      setCatchUp((current) =>
        transitionDirectoryCatchUp(current, {
          type: "settle",
          key: scopeKey,
        }),
      );
    if (engineClient) {
      let active = true;
      void refreshDirectoryAndGroupsRef
        .current({
          clearError: true,
          localOnly: false,
          manageLoading: false,
        })
        .catch(() => undefined)
        .finally(() => {
          if (active) settleCatchUp();
        });
      return () => {
        active = false;
      };
    }
    return subscribeOrganizationReadModelRealtime(
      tearleads,
      organizationId,
      () =>
        refreshDirectoryAndGroupsRef.current({
          clearError: true,
          localOnly: true,
          manageLoading: false,
        }),
      {
        isMutationActive: () => mutatingRef.current,
        onCatchUpSettled: settleCatchUp,
      },
    );
  }, [
    canLoadAuthenticatedOrgData,
    engineClient,
    mutatingRef,
    online,
    organizationId,
    refreshDirectoryAndGroupsRef,
    scopeKey,
    setCatchUp,
    tearleads,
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
  const engineClient = useIdentityEngineClient();
  const mutatingRef = useRef(input.mutating);
  const refreshDirectoryAndGroupsRef = useRef(input.refreshDirectoryAndGroups);
  mutatingRef.current = input.mutating;
  refreshDirectoryAndGroupsRef.current = input.refreshDirectoryAndGroups;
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
  useOrgManagerEngineRefreshEffect({
    canLoadAuthenticatedOrgData: input.canLoadAuthenticatedOrgData,
    catchUpAwaiting: catchUp.status === "awaiting",
    mutating: input.mutating,
    refreshDirectoryAndGroupsRef,
  });

  const remoteReadyRef = useRef(false);
  remoteReadyRef.current = Boolean(
    engineClient &&
      input.canLoadAuthenticatedOrgData &&
      input.online &&
      input.organizationId,
  );

  useEffect(() => {
    if (remoteReadyRef.current) {
      return;
    }
    void refreshDirectoryAndGroupsRef.current({
      localOnly: true,
      manageLoading: false,
    });
  }, [engineClient, input.scopeKey]);

  useOrgManagerRemoteCatchUpEffect({
    canLoadAuthenticatedOrgData: input.canLoadAuthenticatedOrgData,
    engineClient,
    mutatingRef,
    online: input.online,
    organizationId: input.organizationId,
    refreshDirectoryAndGroupsRef,
    scopeKey: input.scopeKey,
    setCatchUp,
    tearleads: input.tearleads,
  });

  useEffect(() => {
    if (engineClient || input.mutating || !input.organizationId) {
      return;
    }
    releaseHeldOrganizationReadModelHint(input.tearleads, input.organizationId);
  }, [engineClient, input.mutating, input.organizationId, input.tearleads]);

  return catchUp.status === "awaiting";
}
