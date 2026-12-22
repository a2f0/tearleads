import type {
  OrganizationDirectoryAndGroups,
  Tearleads,
} from "@tearleads/client-sdk";
import {
  type Dispatch,
  type SetStateAction,
  useEffect,
  useRef,
  useState,
} from "react";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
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
import { useOrgManagerGroupNameRetry } from "./useOrgManagerGroupNameRetry";

interface OrgManagerDirectorySyncInput {
  readonly canLoadAuthenticatedOrgData: boolean;
  readonly groups: OrganizationDirectoryAndGroups["groups"];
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
  readonly online: boolean;
  readonly organizationId: string | null;
  readonly refreshDirectoryAndGroupsRef: DirectoryRefreshRef;
  readonly scopeKey: string;
  readonly setCatchUp: Dispatch<SetStateAction<DirectoryCatchUpState>>;
}): void {
  const {
    canLoadAuthenticatedOrgData,
    engineClient,
    online,
    organizationId,
    refreshDirectoryAndGroupsRef,
    scopeKey,
    setCatchUp,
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
    if (!engineClient) {
      settleCatchUp();
      return;
    }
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
  }, [
    canLoadAuthenticatedOrgData,
    engineClient,
    online,
    organizationId,
    refreshDirectoryAndGroupsRef,
    scopeKey,
    setCatchUp,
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
  const refreshDirectoryAndGroupsRef = useRef(input.refreshDirectoryAndGroups);
  refreshDirectoryAndGroupsRef.current = input.refreshDirectoryAndGroups;
  const catchUpKey =
    engineClient &&
    input.canLoadAuthenticatedOrgData &&
    input.online &&
    input.organizationId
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

  useOrgManagerGroupNameRetry({
    engineClient: input.canLoadAuthenticatedOrgData ? engineClient : null,
    groups: input.groups,
    // As for a new engine revision: this pass must not end the remote one.
    paused: input.mutating || catchUp.status === "awaiting",
    readAgain: () =>
      void refreshDirectoryAndGroupsRef.current({
        clearError: false,
        localOnly: true,
        manageLoading: false,
      }),
    scopeKey: input.scopeKey,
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
    online: input.online,
    organizationId: input.organizationId,
    refreshDirectoryAndGroupsRef,
    scopeKey: input.scopeKey,
    setCatchUp,
  });

  return catchUp.status === "awaiting";
}
