import type {
  ContainerInfo,
  ContainerShareAccessLevel,
  OrganizationDirectoryAndGroups,
  OrganizationDirectoryUser,
  OrganizationGroupSummary,
} from "@tearleads/client-sdk";
import { useCallback, useEffect, useRef } from "react";
import type { LoadContainerInfo } from "../../../../stores/explorer/containerInfo";
import { unknownErrorMessage } from "../../../../utils/unknownErrorMessage";

export const DEFAULT_SHARE_ACCESS_LEVEL: ContainerShareAccessLevel = "write";
const EMPTY_ORGANIZATION_GROUPS: ReadonlyArray<OrganizationGroupSummary> = [];

export type ExplorerContainerInfoGrant = NonNullable<
  ContainerInfo["remoteInfo"]
>["grants"][number];

export interface ReloadExplorerContainerInfoOptions {
  optimisticGrant?: ExplorerContainerInfoGrant | null;
  preserveDrafts?: boolean;
  resetDrafts?: boolean;
}

export type ReloadExplorerContainerInfo = (
  options?: ReloadExplorerContainerInfoOptions,
) => Promise<void>;

export function upsertContainerInfoGrant(
  info: ContainerInfo,
  grant: ExplorerContainerInfoGrant | null,
  containerId: string,
): ContainerInfo {
  if (!grant || !info.remoteInfo) {
    return info;
  }
  const existingGrantIndex = info.remoteInfo.grants.findIndex(
    (candidate) =>
      candidate.subjectType === grant.subjectType &&
      candidate.subjectId === grant.subjectId,
  );
  const grants =
    existingGrantIndex === -1
      ? [...info.remoteInfo.grants, grant]
      : info.remoteInfo.grants.map((candidate, index) =>
          index === existingGrantIndex ? { ...candidate, ...grant } : candidate,
        );
  const directGrantRow = {
    ...grant,
    inherited: false,
    sourceContainerId: containerId,
  };
  const existingGrantRowIndex = info.remoteInfo.grantRows.findIndex(
    (candidate) =>
      !candidate.inherited &&
      candidate.sourceContainerId === containerId &&
      candidate.subjectType === grant.subjectType &&
      candidate.subjectId === grant.subjectId,
  );
  const grantRows =
    existingGrantRowIndex === -1
      ? [...info.remoteInfo.grantRows, directGrantRow]
      : info.remoteInfo.grantRows.map((candidate, index) =>
          index === existingGrantRowIndex
            ? { ...candidate, ...directGrantRow }
            : candidate,
        );
  return {
    ...info,
    remoteInfo: { ...info.remoteInfo, grantRows, grants },
  };
}

export function getContainerInfoShareableGroups(
  remoteInfo: NonNullable<ContainerInfo["remoteInfo"]>,
) {
  const directlyGrantedGroupIds = new Set(
    remoteInfo.grants.flatMap((grant) =>
      grant.subjectType === "group" ? [grant.subjectId] : [],
    ),
  );
  // A share binds to the signed name the user chose, so a group without a
  // readable name cannot be a share target.
  return remoteInfo.groups.filter(
    (group) =>
      group.currentState &&
      !group.nameUnreadable &&
      group.name !== "" &&
      !directlyGrantedGroupIds.has(group.groupId),
  );
}

// Roster members a folder can be shared with directly: active, not the
// viewer, and not already holding a direct grant on this folder.
export function getContainerInfoShareableUsers(
  remoteInfo: NonNullable<ContainerInfo["remoteInfo"]>,
  directoryUsers: ReadonlyArray<OrganizationDirectoryUser>,
): OrganizationDirectoryUser[] {
  const directlyGrantedUserIds = new Set(
    remoteInfo.grants.flatMap((grant) =>
      grant.subjectType === "user" ? [grant.subjectId] : [],
    ),
  );
  return directoryUsers.filter(
    (user) =>
      user.status === "active" &&
      !user.isSelf &&
      !directlyGrantedUserIds.has(user.userId),
  );
}

function replaceContainerInfoOrganizationGroups(
  info: ContainerInfo,
  groups: ReadonlyArray<OrganizationGroupSummary>,
): ContainerInfo {
  return info.remoteInfo
    ? { ...info, remoteInfo: { ...info.remoteInfo, groups: [...groups] } }
    : info;
}

function nextDraftShareGroupId(
  info: ContainerInfo,
  currentGroupId: string,
  resetDrafts: boolean,
): string {
  const shareableGroups = info.remoteInfo
    ? getContainerInfoShareableGroups(info.remoteInfo)
    : [];
  if (
    !resetDrafts &&
    shareableGroups.some((group) => group.groupId === currentGroupId)
  ) {
    return currentGroupId;
  }
  return shareableGroups[0]?.groupId ?? "";
}

export function useMountedRef() {
  const isMountedRef = useRef(false);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);
  return isMountedRef;
}

function commitContainerInfo(params: {
  containerId: string;
  containerInfoRef: { current: ContainerInfo | null };
  info: ContainerInfo;
  options?: ReloadExplorerContainerInfoOptions;
  setContainerInfo: (info: ContainerInfo) => void;
  setDraftShareGroupId: (updater: (current: string) => string) => void;
}) {
  const options = params.options ?? {};
  const updatedInfo = upsertContainerInfoGrant(
    params.info,
    options.optimisticGrant ?? null,
    params.containerId,
  );
  params.containerInfoRef.current = updatedInfo;
  params.setContainerInfo(updatedInfo);
  if (!options.preserveDrafts) {
    params.setDraftShareGroupId((current) =>
      nextDraftShareGroupId(updatedInfo, current, options.resetDrafts ?? false),
    );
  }
}

export function useContainerInfoAutoReload(params: {
  containerId: string;
  presentationScope?: object | null | undefined;
  reloadContainerInfo: ReloadExplorerContainerInfo;
  reloadToken?: string | null | undefined;
}) {
  const previousContainerIdRef = useRef<string | null>(null);
  const previousPresentationScopeRef = useRef(params.presentationScope);
  useEffect(() => {
    const resetDrafts =
      previousContainerIdRef.current !== params.containerId ||
      previousPresentationScopeRef.current !== params.presentationScope;
    previousContainerIdRef.current = params.containerId;
    previousPresentationScopeRef.current = params.presentationScope;
    if (params.presentationScope === null) {
      return;
    }
    void params.reloadContainerInfo({
      preserveDrafts: !resetDrafts,
      resetDrafts,
    });
  }, [
    params.containerId,
    params.presentationScope,
    params.reloadContainerInfo,
    params.reloadToken,
  ]);
}

export function useContainerInfoOrganizationGroups(params: {
  readonly containerId: string;
  readonly containerInfoRef: { current: ContainerInfo | null };
  readonly projection?: OrganizationDirectoryAndGroups | null | undefined;
  readonly revision: number;
  readonly setContainerInfo: (info: ContainerInfo) => void;
  readonly setDraftShareGroupId: (updater: (current: string) => string) => void;
}) {
  const groups =
    params.revision > 0
      ? (params.projection?.groups ?? EMPTY_ORGANIZATION_GROUPS)
      : null;
  const groupsRef = useRef<ReadonlyArray<OrganizationGroupSummary> | null>(
    groups,
  );
  groupsRef.current = groups;
  useEffect(() => {
    if (groups === null || !params.containerInfoRef.current) {
      return;
    }
    commitContainerInfo({
      containerId: params.containerId,
      containerInfoRef: params.containerInfoRef,
      info: replaceContainerInfoOrganizationGroups(
        params.containerInfoRef.current,
        groups,
      ),
      setContainerInfo: params.setContainerInfo,
      setDraftShareGroupId: params.setDraftShareGroupId,
    });
  }, [
    groups,
    params.containerId,
    params.containerInfoRef,
    params.setContainerInfo,
    params.setDraftShareGroupId,
  ]);
  return groupsRef;
}

export type ContainerInfoReloadMode = "blocking" | "quiet";

export type ContainerInfoReloadState =
  | { readonly status: "idle" }
  | {
      readonly mode: ContainerInfoReloadMode;
      readonly requestId: number;
      readonly status: "loading";
    };

export type ContainerInfoReloadEvent =
  | {
      readonly mode: ContainerInfoReloadMode;
      readonly requestId: number;
      readonly type: "start";
    }
  | { readonly requestId: number; readonly type: "settle" };

export const INITIAL_CONTAINER_INFO_RELOAD_STATE: ContainerInfoReloadState = {
  status: "idle",
};

export function transitionContainerInfoReload(
  state: ContainerInfoReloadState,
  event: ContainerInfoReloadEvent,
): ContainerInfoReloadState {
  switch (event.type) {
    case "start": {
      // A quiet refresh superseding an in-flight blocking refresh inherits
      // blocking mode until the superseding request settles.
      const mode: ContainerInfoReloadMode =
        state.status === "loading" && state.mode === "blocking"
          ? "blocking"
          : event.mode;
      return { mode, requestId: event.requestId, status: "loading" };
    }
    case "settle":
      return state.status === "loading" && state.requestId === event.requestId
        ? INITIAL_CONTAINER_INFO_RELOAD_STATE
        : state;
  }
}

export function isBlockingContainerInfoReload(
  state: ContainerInfoReloadState,
): boolean {
  return state.status === "loading" && state.mode === "blocking";
}

type GroupsLoading = Promise<ReadonlyArray<OrganizationGroupSummary>>;

interface ContainerInfoReloadRuntime {
  readonly containerId: string;
  readonly containerInfoRef: { current: ContainerInfo | null };
  readonly dispatchReload: (event: ContainerInfoReloadEvent) => void;
  readonly isMountedRef: { current: boolean };
  readonly loadContainerInfo: LoadContainerInfo;
  readonly organizationGroupsRef: {
    current: ReadonlyArray<OrganizationGroupSummary> | null;
  };
  readonly requestIdRef: { current: number };
  readonly setContainerInfo: (info: ContainerInfo | null) => void;
  readonly setContainerInfoError: (error: string | null) => void;
  readonly setDraftShareAccessLevel: (value: ContainerShareAccessLevel) => void;
  readonly setDraftShareGroupId: (
    value: string | ((current: string) => string),
  ) => void;
  readonly setPanelError: (error: string | null) => void;
}

function isCurrentRequest(
  runtime: ContainerInfoReloadRuntime,
  requestId: number,
): boolean {
  return (
    runtime.isMountedRef.current && runtime.requestIdRef.current === requestId
  );
}

function resetContainerInfoState(runtime: ContainerInfoReloadRuntime): void {
  runtime.containerInfoRef.current = null;
  runtime.setContainerInfo(null);
  runtime.setDraftShareGroupId("");
  runtime.setDraftShareAccessLevel(DEFAULT_SHARE_ACCESS_LEVEL);
  runtime.setPanelError(null);
}

/**
 * Loads the container info. While group names are still on their way it carries
 * the ones already on screen, so that a refresh does not blank them.
 */
async function loadInfoWithKnownGroups(
  runtime: ContainerInfoReloadRuntime,
): Promise<{
  readonly groupsLoading: GroupsLoading | null;
  readonly info: ContainerInfo;
}> {
  const shown = runtime.containerInfoRef.current?.remoteInfo?.groups;
  const pending: { groups: GroupsLoading | null } = { groups: null };
  const info = await runtime.loadContainerInfo(
    runtime.containerId,
    (groups) => {
      pending.groups = groups;
      // A superseded reload never looks at them again.
      void groups.catch(() => undefined);
    },
  );
  const live = runtime.organizationGroupsRef.current;
  const groups = live ?? (pending.groups ? shown : null);
  return {
    groupsLoading: pending.groups,
    info: groups ? replaceContainerInfoOrganizationGroups(info, groups) : info,
  };
}

/**
 * Adds group names to the info on screen once they arrive. A failure is reported
 * beside the info, which stays usable without them.
 */
async function mergeOrganizationGroups(
  runtime: ContainerInfoReloadRuntime,
  requestId: number,
  groupsLoading: GroupsLoading,
): Promise<void> {
  try {
    const groups = await groupsLoading;
    const info = runtime.containerInfoRef.current;
    // The organization's live projection has newer names than this load.
    const superseded = runtime.organizationGroupsRef.current !== null;
    if (superseded || !info || !isCurrentRequest(runtime, requestId)) {
      return;
    }
    commitContainerInfo({
      containerId: runtime.containerId,
      containerInfoRef: runtime.containerInfoRef,
      info: replaceContainerInfoOrganizationGroups(info, groups),
      setContainerInfo: runtime.setContainerInfo,
      setDraftShareGroupId: runtime.setDraftShareGroupId,
    });
  } catch (error) {
    // Live names make this load's failure irrelevant.
    const superseded = runtime.organizationGroupsRef.current !== null;
    if (!superseded && isCurrentRequest(runtime, requestId)) {
      runtime.setContainerInfoError(unknownErrorMessage(error));
    }
  }
}

export async function reloadExplorerContainerInfo(
  runtime: ContainerInfoReloadRuntime,
  options: ReloadExplorerContainerInfoOptions,
): Promise<void> {
  const requestId = runtime.requestIdRef.current + 1;
  const commitInfo = (
    info: ContainerInfo,
    commitOptions: ReloadExplorerContainerInfoOptions = {},
  ) =>
    commitContainerInfo({
      containerId: runtime.containerId,
      containerInfoRef: runtime.containerInfoRef,
      info,
      options: commitOptions,
      setContainerInfo: runtime.setContainerInfo,
      setDraftShareGroupId: runtime.setDraftShareGroupId,
    });
  runtime.requestIdRef.current = requestId;
  const reloadMode: ContainerInfoReloadMode =
    options.preserveDrafts &&
    !options.resetDrafts &&
    runtime.containerInfoRef.current !== null
      ? "quiet"
      : "blocking";
  runtime.dispatchReload({ mode: reloadMode, requestId, type: "start" });
  runtime.setContainerInfoError(null);
  if (options.resetDrafts) {
    resetContainerInfoState(runtime);
  }
  const optimisticInfo = runtime.containerInfoRef.current;
  if (options.optimisticGrant && !options.resetDrafts && optimisticInfo) {
    commitInfo(optimisticInfo, { optimisticGrant: options.optimisticGrant });
  }
  try {
    const { groupsLoading, info } = await loadInfoWithKnownGroups(runtime);
    if (!isCurrentRequest(runtime, requestId)) {
      return;
    }
    commitInfo(info, options);
    if (groupsLoading) {
      void mergeOrganizationGroups(runtime, requestId, groupsLoading);
    }
  } catch (error) {
    if (!isCurrentRequest(runtime, requestId)) {
      return;
    }
    if (!options.optimisticGrant || !runtime.containerInfoRef.current) {
      runtime.containerInfoRef.current = null;
      runtime.setContainerInfo(null);
    }
    runtime.setContainerInfoError(unknownErrorMessage(error));
  } finally {
    if (isCurrentRequest(runtime, requestId)) {
      runtime.dispatchReload({ requestId, type: "settle" });
    }
  }
}

/**
 * The session a share runs in. The share callbacks can outlive an
 * organization or identity switch, so this, not their identity, says whether
 * a pending share still belongs to the current runtime.
 */
export interface ExplorerShareScope {
  readonly domainScope: object;
  readonly organizationId: string | null | undefined;
  readonly signingFingerprint: string | null | undefined;
  readonly userId: string | null | undefined;
}

function sameShareScope(a: ExplorerShareScope, b: ExplorerShareScope) {
  return (
    a.domainScope === b.domainScope &&
    a.organizationId === b.organizationId &&
    a.signingFingerprint === b.signingFingerprint &&
    a.userId === b.userId
  );
}

/**
 * Captures the scope and container a share was started in and reports
 * whether they are still current. A share waits one frame for its busy panel
 * to paint before it runs, so a scope switch, a different container, or an
 * unmounted panel in that frame must stop the captured share rather than run
 * it against the replacement runtime.
 */
export function useShareScopeGuard(
  shareScope: ExplorerShareScope,
  containerId: string,
): () => () => boolean {
  const latest = useRef({ containerId, mounted: false, shareScope });
  latest.current.containerId = containerId;
  latest.current.shareScope = shareScope;
  useEffect(() => {
    latest.current.mounted = true;
    return () => {
      latest.current.mounted = false;
    };
  }, []);

  return useCallback(() => {
    const captured = { ...latest.current };
    return () =>
      latest.current.mounted &&
      latest.current.containerId === captured.containerId &&
      sameShareScope(latest.current.shareScope, captured.shareScope);
  }, []);
}
