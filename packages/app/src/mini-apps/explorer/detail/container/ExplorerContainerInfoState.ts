import type {
  ContainerInfo,
  OrganizationDirectoryAndGroups,
} from "@tearleads/client-sdk";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { useContainerAccessChanges } from "../../../../stores/explorer/containerAccessChanges";
import type { LoadContainerInfo } from "../../../../stores/explorer/containerInfo";
import {
  type ContainerInfoLoadOutcome,
  createContainerInfoRefresh,
} from "../../../../stores/explorer/containerInfoRefreshMachine";
import { useContainerInfoOrganizationGroups } from "./explorerContainerInfoGroups";
import {
  DEFAULT_SHARE_ACCESS_LEVEL,
  getContainerInfoShareableGroups,
  INITIAL_CONTAINER_INFO_RELOAD_STATE,
  isBlockingContainerInfoReload,
  type ReloadExplorerContainerInfo,
  type ReloadExplorerContainerInfoOptions,
  reloadExplorerContainerInfo,
  transitionContainerInfoReload,
  useContainerInfoAutoReload,
  useMountedRef,
  useShareRecipientPick,
} from "./explorerContainerInfoStateHelpers";

export {
  type ContainerInfoShareSubmitState,
  type ExplorerContainerInfoUserShareRequest,
  INITIAL_SHARE_SUBMIT_STATE,
  useExplorerContainerInfoGroupShare,
  useExplorerContainerInfoUserShare,
} from "../sharing/containerInfoShareActions";

interface ExplorerContainerInfoParams {
  containerId: string;
  loadContainerInfo: LoadContainerInfo;
  online?: boolean | undefined;
  organizationReadModelProjection?:
    | OrganizationDirectoryAndGroups
    | null
    | undefined;
  organizationReadModelRevision?: number | undefined;
  organizationReadModelScope?: object | null | undefined;
  reloadToken?: string | null | undefined;
}

function useScopedContainerInfoState(
  presentationScope: object | null | undefined,
) {
  const [containerInfo, setContainerInfoState] = useState<ContainerInfo | null>(
    null,
  );
  const [committedPresentationScope, setCommittedPresentationScope] =
    useState(presentationScope);
  const setContainerInfo = useCallback(
    (info: ContainerInfo | null) => {
      setContainerInfoState(info);
      setCommittedPresentationScope(presentationScope);
    },
    [presentationScope],
  );
  const hasCurrentPresentationScope =
    presentationScope === undefined ||
    (presentationScope !== null &&
      committedPresentationScope === presentationScope);
  return { containerInfo, hasCurrentPresentationScope, setContainerInfo };
}

function usePickedShareGroup(
  info: ContainerInfo | null,
  memberGroupId: string | null | undefined,
) {
  const groups =
    info?.remoteInfo &&
    getContainerInfoShareableGroups(info.remoteInfo, memberGroupId);
  return useShareRecipientPick(
    groups ? groups.map(({ groupId }) => groupId) : null,
  );
}

function useContainerInfoReloadState() {
  const [reloadState, dispatchReload] = useReducer(
    transitionContainerInfoReload,
    INITIAL_CONTAINER_INFO_RELOAD_STATE,
  );
  return {
    dispatchReload,
    isLoadingContainerInfo: isBlockingContainerInfoReload(reloadState),
  };
}

/**
 * Runs `load` when the panel shows another folder or scope, and again, quietly,
 * when the folder's sync status changes, the app goes offline or online, a load
 * has failed, or the access to a folder may have changed elsewhere. Returns the
 * panel's way to run it.
 */
function useContainerInfoReloads(params: {
  containerId: string;
  load: (
    options?: ReloadExplorerContainerInfoOptions,
  ) => Promise<ContainerInfoLoadOutcome>;
  online: boolean;
  presentationScope: object | null | undefined;
  reloadToken: string | null | undefined;
}): ReloadExplorerContainerInfo {
  const { load, presentationScope } = params;
  const refreshRef = useRef<() => void>(() => undefined);
  const [refresh] = useState(() =>
    createContainerInfoRefresh(() => refreshRef.current()),
  );
  const reload = useCallback<ReloadExplorerContainerInfo>(
    (options) => {
      // What failed for another folder says nothing about this one.
      if (options?.resetDrafts) refresh.stop();
      return refresh.track(() => load(options));
    },
    [load, refresh],
  );
  refreshRef.current = () => {
    if (presentationScope === null) return;
    void reload({ automatic: true, preserveDrafts: true });
  };
  useContainerAccessChanges(refresh.changed);
  useEffect(() => refresh.stop, [refresh]);
  useContainerInfoAutoReload({
    containerId: params.containerId,
    online: params.online,
    presentationScope,
    reloadContainerInfo: reload,
    reloadToken: params.reloadToken,
  });
  return reload;
}

export function useExplorerContainerInfo(params: ExplorerContainerInfoParams) {
  const {
    containerId,
    loadContainerInfo,
    online = true,
    organizationReadModelProjection,
    organizationReadModelRevision = 0,
    organizationReadModelScope,
    reloadToken,
  } = params;
  const scoped = useScopedContainerInfoState(organizationReadModelScope);
  const [containerInfoError, setContainerInfoError] = useState<string | null>(
    null,
  );
  const [draftShareAccessLevel, setDraftShareAccessLevel] = useState(
    DEFAULT_SHARE_ACCESS_LEVEL,
  );
  const [pickedGroupId, setPickedGroupId] = usePickedShareGroup(
    scoped.containerInfo,
    organizationReadModelProjection?.memberGroupId,
  );
  const { dispatchReload, isLoadingContainerInfo } =
    useContainerInfoReloadState();
  const [panelError, setPanelError] = useState<string | null>(null);
  const isMountedRef = useMountedRef();
  const containerInfoRef = useRef<ContainerInfo | null>(null);
  const loadContainerInfoRef = useRef(loadContainerInfo);
  loadContainerInfoRef.current = loadContainerInfo;
  const [liveGroups, groupsError] = useContainerInfoOrganizationGroups({
    containerId,
    containerInfoRef,
    projection: organizationReadModelProjection,
    revision: organizationReadModelRevision,
    setContainerInfo: scoped.setContainerInfo,
  });
  const requestIdRef = useRef(0);

  const load = useCallback(
    (options: ReloadExplorerContainerInfoOptions = {}) =>
      reloadExplorerContainerInfo(
        {
          containerId,
          containerInfoRef,
          dispatchReload,
          isMountedRef,
          loadContainerInfo: (...args) => loadContainerInfoRef.current(...args),
          organizationGroupsRef: liveGroups,
          requestIdRef,
          setContainerInfo: scoped.setContainerInfo,
          setContainerInfoError,
          setDraftShareAccessLevel,
          setPanelError,
          setPickedGroupId,
        },
        options,
      ),
    [containerId, dispatchReload, scoped.setContainerInfo, setPickedGroupId],
  );
  const reloadContainerInfo = useContainerInfoReloads({
    containerId,
    load,
    online,
    presentationScope: organizationReadModelScope,
    reloadToken,
  });
  const inScope = scoped.hasCurrentPresentationScope;

  return {
    containerInfo: inScope ? scoped.containerInfo : null,
    containerInfoError: inScope ? (containerInfoError ?? groupsError) : null,
    draftShareAccessLevel: inScope
      ? draftShareAccessLevel
      : DEFAULT_SHARE_ACCESS_LEVEL,
    draftShareGroupId: inScope ? pickedGroupId : "",
    isLoadingContainerInfo: inScope ? isLoadingContainerInfo : false,
    panelError: inScope ? panelError : null,
    reloadContainerInfo,
    setDraftShareAccessLevel,
    setDraftShareGroupId: setPickedGroupId,
    setPanelError,
  };
}
