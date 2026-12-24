import type {
  ContainerInfo,
  ContainerShareAccessLevel,
  OrganizationDirectoryUser,
  OrganizationGroupSummary,
} from "@tearleads/client-sdk";
import { useCallback, useEffect, useRef, useState } from "react";
import type { LoadContainerInfo } from "../../../../stores/explorer/containerInfo";
import type { ContainerInfoLoadOutcome } from "../../../../stores/explorer/containerInfoRefreshMachine";
import { unknownErrorMessage } from "../../../../utils/unknownErrorMessage";

export const DEFAULT_SHARE_ACCESS_LEVEL: ContainerShareAccessLevel = "write";

export type ExplorerContainerInfoGrant = NonNullable<
  ContainerInfo["remoteInfo"]
>["grants"][number];

export interface ReloadExplorerContainerInfoOptions {
  /** Nobody waits for it, so what is on screen stays until it has loaded. */
  automatic?: boolean;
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

export function replaceContainerInfoOrganizationGroups(
  info: ContainerInfo,
  groups: ReadonlyArray<OrganizationGroupSummary>,
): ContainerInfo {
  return info.remoteInfo
    ? { ...info, remoteInfo: { ...info.remoteInfo, groups: [...groups] } }
    : info;
}

/**
 * Whom the next share goes to: the picked recipient, or "". Nobody is
 * preselected, and a pick is dropped as soon as it can no longer be shared with,
 * even if it can be again later, so that a share only goes to a choice that
 * still stands. `shareableIds` is null while they are not known.
 */
export function useShareRecipientPick(
  shareableIds: ReadonlyArray<string> | null,
): readonly [string, (id: string) => void] {
  const [picked, setPicked] = useState("");
  const isShareable = shareableIds?.includes(picked) ?? false;
  if (shareableIds !== null && !isShareable && picked !== "") setPicked("");
  return [isShareable ? picked : "", setPicked];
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

export function commitContainerInfo(params: {
  containerId: string;
  containerInfoRef: { current: ContainerInfo | null };
  info: ContainerInfo;
  options?: ReloadExplorerContainerInfoOptions;
  setContainerInfo: (info: ContainerInfo) => void;
}) {
  const updatedInfo = upsertContainerInfoGrant(
    params.info,
    params.options?.optimisticGrant ?? null,
    params.containerId,
  );
  params.containerInfoRef.current = updatedInfo;
  params.setContainerInfo(updatedInfo);
}

export function useContainerInfoAutoReload(params: {
  containerId: string;
  /** Going offline or online loads again, as what is shown may be old then. */
  online: boolean;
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
    params.online,
    params.presentationScope,
    params.reloadContainerInfo,
    params.reloadToken,
  ]);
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

/** Group names from the organization's live projection. */
export interface LiveOrganizationGroups {
  /** The names, or `null` while there is no projection. */
  current: ReadonlyArray<OrganizationGroupSummary> | null;
  /** Records that loading the names failed, or `null` once that is over. */
  readonly setLoadError: (error: string | null) => void;
}

type GroupsLoading = Promise<ReadonlyArray<OrganizationGroupSummary>>;

interface ContainerInfoReloadRuntime {
  readonly containerId: string;
  readonly containerInfoRef: { current: ContainerInfo | null };
  readonly dispatchReload: (event: ContainerInfoReloadEvent) => void;
  readonly isMountedRef: { current: boolean };
  readonly loadContainerInfo: LoadContainerInfo;
  readonly organizationGroupsRef: LiveOrganizationGroups;
  readonly requestIdRef: { current: number };
  readonly setContainerInfo: (info: ContainerInfo | null) => void;
  readonly setContainerInfoError: (error: string | null) => void;
  readonly setDraftShareAccessLevel: (value: ContainerShareAccessLevel) => void;
  readonly setPanelError: (error: string | null) => void;
  readonly setPickedGroupId: (groupId: string) => void;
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
  runtime.setPickedGroupId("");
  runtime.setDraftShareAccessLevel(DEFAULT_SHARE_ACCESS_LEVEL);
  runtime.setPanelError(null);
}

/**
 * Loads the container info. While group names are still on their way it carries
 * the ones already on screen, so that a refresh does not blank them. It asks for
 * no names while the organization's live projection has them, since those would
 * be discarded. Live names go away only when the scope changes, and the panel
 * then loads again or shows nothing. Access data on screen stays when a load
 * has none, as while offline; `isOld` says so.
 */
async function loadInfoWithKnownGroups(
  runtime: ContainerInfoReloadRuntime,
): Promise<{
  readonly groupsLoading: GroupsLoading | null;
  readonly info: ContainerInfo;
  readonly isOld: boolean;
}> {
  const shown = runtime.containerInfoRef.current?.remoteInfo ?? null;
  const pending: { groups: GroupsLoading | null } = { groups: null };
  const hasLiveNames = runtime.organizationGroupsRef.current !== null;
  const loaded = await runtime.loadContainerInfo(
    runtime.containerId,
    hasLiveNames
      ? null
      : (groups) => {
          pending.groups = groups;
          // A superseded reload never looks at them again.
          void groups.catch(() => undefined);
        },
  );
  const info = loaded.remoteInfo ? loaded : { ...loaded, remoteInfo: shown };
  const live = runtime.organizationGroupsRef.current;
  const groups = live ?? (pending.groups ? shown?.groups : null);
  return {
    groupsLoading: pending.groups,
    info: groups ? replaceContainerInfoOrganizationGroups(info, groups) : info,
    isOld: loaded.remoteInfo === null && shown !== null,
  };
}

/**
 * Adds group names to the info on screen once they arrive. A failure is recorded
 * for the panel to report beside the info, which stays usable without them.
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
    });
    runtime.organizationGroupsRef.setLoadError(null);
  } catch (error) {
    // Live names make this load's failure irrelevant.
    const superseded = runtime.organizationGroupsRef.current !== null;
    if (!superseded && isCurrentRequest(runtime, requestId)) {
      runtime.organizationGroupsRef.setLoadError(unknownErrorMessage(error));
    }
  }
}

/** Shows a grant that was just made, before the server's answer has it. */
function showOptimisticGrant(
  runtime: ContainerInfoReloadRuntime,
  info: ContainerInfo,
  optimisticGrant: ExplorerContainerInfoGrant,
): void {
  commitContainerInfo({
    containerId: runtime.containerId,
    containerInfoRef: runtime.containerInfoRef,
    info,
    options: { optimisticGrant },
    setContainerInfo: runtime.setContainerInfo,
  });
}

function reloadModeOf(
  runtime: ContainerInfoReloadRuntime,
  options: ReloadExplorerContainerInfoOptions,
): ContainerInfoReloadMode {
  if (options.automatic) return "quiet";
  const isRefresh = options.preserveDrafts && !options.resetDrafts;
  return isRefresh && runtime.containerInfoRef.current !== null
    ? "quiet"
    : "blocking";
}

/** A load that a newer one has replaced counts as loaded, as nothing is due for it. */
export async function reloadExplorerContainerInfo(
  runtime: ContainerInfoReloadRuntime,
  options: ReloadExplorerContainerInfoOptions,
): Promise<ContainerInfoLoadOutcome> {
  const requestId = runtime.requestIdRef.current + 1;
  runtime.requestIdRef.current = requestId;
  const mode = reloadModeOf(runtime, options);
  runtime.dispatchReload({ mode, requestId, type: "start" });
  if (options.resetDrafts) {
    resetContainerInfoState(runtime);
  }
  const shown = runtime.containerInfoRef.current;
  // An error beside info on screen stays until what failed has loaded.
  if (!shown && !options.automatic) {
    runtime.organizationGroupsRef.setLoadError(null);
    runtime.setContainerInfoError(null);
  }
  if (options.optimisticGrant && shown) {
    showOptimisticGrant(runtime, shown, options.optimisticGrant);
  }
  try {
    const { groupsLoading, info, isOld } =
      await loadInfoWithKnownGroups(runtime);
    if (!isCurrentRequest(runtime, requestId)) {
      return "loaded";
    }
    commitContainerInfo({
      containerId: runtime.containerId,
      containerInfoRef: runtime.containerInfoRef,
      info,
      options,
      setContainerInfo: runtime.setContainerInfo,
    });
    if (!isOld) runtime.setContainerInfoError(null);
    if (groupsLoading) {
      void mergeOrganizationGroups(runtime, requestId, groupsLoading);
    }
    return "loaded";
  } catch (error) {
    if (!isCurrentRequest(runtime, requestId)) {
      return "loaded";
    }
    // Any info still on screen stays there, beside the error.
    runtime.setContainerInfoError(unknownErrorMessage(error));
    return "failed";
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
