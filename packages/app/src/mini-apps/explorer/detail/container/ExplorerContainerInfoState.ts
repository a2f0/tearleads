import {
  type ContainerInfo,
  type ContainerShareAccessLevel,
  GroupShareNameMismatchError,
  type OrganizationDirectoryAndGroups,
  UnverifiedUserIdentityError,
} from "@tearleads/client-sdk";
import { isFolderKeyNotRenewedError } from "@tearleads/client-sdk/engine-workflows";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import { runAfterBusyPaint } from "../../../../components/mini-app/MiniAppLayout";
import { useContainerAccessChanges } from "../../../../stores/explorer/containerAccessChanges";
import type { LoadContainerInfo } from "../../../../stores/explorer/containerInfo";
import {
  type ContainerInfoLoadOutcome,
  createContainerInfoRefresh,
} from "../../../../stores/explorer/containerInfoRefreshMachine";
import { EXPLORER_LABELS } from "../../labels";
import { useContainerInfoOrganizationGroups } from "./explorerContainerInfoGroups";
import {
  DEFAULT_SHARE_ACCESS_LEVEL,
  type ExplorerShareScope,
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
  useShareScopeGuard,
} from "./explorerContainerInfoStateHelpers";

interface ExplorerContainerInfoShareParams {
  canShareContainer: boolean;
  containerId: string;
  isSubmitting: boolean;
  logError: (message: string | Error, cause?: unknown) => void;
  reloadContainerInfo: ReloadExplorerContainerInfo;
  setIsSubmitting: (value: boolean) => void;
  setPanelError: (error: string | null) => void;
  shareScope: ExplorerShareScope;
}

interface ExplorerContainerInfoGroupShareParams
  extends ExplorerContainerInfoShareParams {
  draftShareAccessLevel: ContainerShareAccessLevel;
  draftShareGroupId: string;
  /**
   * The label the user picked the group by. Passed to the share so the SDK
   * can check it against the name committed in the signed group policy.
   */
  draftShareGroupName?: string | undefined;
  shareWithGroup: (
    containerId: string,
    groupId: string,
    accessLevel: ContainerShareAccessLevel,
    options: { expectedGroupName: string },
  ) => Promise<boolean>;
}

interface ExplorerContainerInfoUserShareParams
  extends ExplorerContainerInfoShareParams {
  shareWithUser: (
    containerId: string,
    userId: string,
    accessLevel: ContainerShareAccessLevel,
  ) => Promise<boolean>;
}

export interface ExplorerContainerInfoUserShareRequest {
  accessLevel: ContainerShareAccessLevel;
  // The roster pick and the demo peer report their own failure.
  failureLabel: string;
  userId: string;
}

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

function usePickedShareGroup(info: ContainerInfo | null) {
  const groups =
    info?.remoteInfo && getContainerInfoShareableGroups(info.remoteInfo);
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
  const {
    containerInfo,
    hasCurrentPresentationScope,
    setContainerInfo: setScopedContainerInfo,
  } = useScopedContainerInfoState(organizationReadModelScope);
  const [containerInfoError, setContainerInfoError] = useState<string | null>(
    null,
  );
  const [draftShareAccessLevel, setDraftShareAccessLevel] = useState(
    DEFAULT_SHARE_ACCESS_LEVEL,
  );
  const [pickedGroupId, setPickedGroupId] = usePickedShareGroup(containerInfo);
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
    setContainerInfo: setScopedContainerInfo,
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
          setContainerInfo: setScopedContainerInfo,
          setContainerInfoError,
          setDraftShareAccessLevel,
          setPanelError,
          setPickedGroupId,
        },
        options,
      ),
    [containerId, dispatchReload, setPickedGroupId, setScopedContainerInfo],
  );
  const reloadContainerInfo = useContainerInfoReloads({
    containerId,
    load,
    online,
    presentationScope: organizationReadModelScope,
    reloadToken,
  });

  return {
    containerInfo: hasCurrentPresentationScope ? containerInfo : null,
    containerInfoError: hasCurrentPresentationScope
      ? (containerInfoError ?? groupsError)
      : null,
    draftShareAccessLevel: hasCurrentPresentationScope
      ? draftShareAccessLevel
      : DEFAULT_SHARE_ACCESS_LEVEL,
    draftShareGroupId: hasCurrentPresentationScope ? pickedGroupId : "",
    isLoadingContainerInfo: hasCurrentPresentationScope
      ? isLoadingContainerInfo
      : false,
    panelError: hasCurrentPresentationScope ? panelError : null,
    reloadContainerInfo,
    setDraftShareAccessLevel,
    setDraftShareGroupId: setPickedGroupId,
    setPanelError,
  };
}

// The shared submit body of the group and user share flows: run the share,
// surface its failure label, and optimistically fold the new grant into the
// panel's container info on success. A thrown share is reported by the SDK
// before it reaches this catch; only the label is the panel's to choose.
// A share settling after a folder or session switch still ends the busy
// state, but its reload and label belong to the scope it started in.
async function runContainerInfoShare(params: {
  errorLabel: string;
  // A label for a specific thrown error, taking precedence over errorLabel
  // when it returns one.
  errorLabelFor?: ((error: unknown) => string | null) | undefined;
  failureLabel: string;
  // Whether the scope the share was started in is still current.
  isCurrent: () => boolean;
  logError: (message: string | Error, cause?: unknown) => void;
  optimisticGrant: NonNullable<
    ReloadExplorerContainerInfoOptions["optimisticGrant"]
  >;
  reloadContainerInfo: ReloadExplorerContainerInfo;
  setIsSubmitting: (value: boolean) => void;
  setPanelError: (error: string | null) => void;
  share: () => Promise<boolean>;
}): Promise<void> {
  const {
    errorLabel,
    errorLabelFor,
    failureLabel,
    isCurrent,
    logError,
    optimisticGrant,
    reloadContainerInfo,
    setIsSubmitting,
    setPanelError,
    share,
  } = params;
  setIsSubmitting(true);
  setPanelError(null);
  try {
    // Sharing seals keys on the main thread; paint the busy panel first so
    // its spinner keeps turning while that runs.
    const shared = await runAfterBusyPaint(isCurrent, share);
    if (shared === undefined || !isCurrent()) {
      return;
    }
    if (!shared) {
      setPanelError(failureLabel);
      return;
    }

    await reloadContainerInfo({ optimisticGrant });
  } catch (error) {
    // The panel shows a fixed label; keep the cause for diagnosis.
    logError(errorLabel, error);
    if (isCurrent()) {
      setPanelError(errorLabelFor?.(error) ?? errorLabel);
    }
  } finally {
    setIsSubmitting(false);
  }
}

export function useExplorerContainerInfoGroupShare(
  params: ExplorerContainerInfoGroupShareParams,
) {
  const {
    canShareContainer,
    containerId,
    draftShareAccessLevel,
    draftShareGroupId,
    draftShareGroupName,
    isSubmitting,
    logError,
    reloadContainerInfo,
    setIsSubmitting,
    setPanelError,
    shareWithGroup,
  } = params;
  const captureShareScope = useShareScopeGuard(params.shareScope, containerId);

  return useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (isSubmitting || !canShareContainer) {
        return;
      }

      if (!draftShareGroupId) {
        setPanelError(EXPLORER_LABELS.containerInfoChooseGroupError);
        return;
      }
      // Without the label the user chose, the SDK cannot bind the share to the
      // signed group name. The picker still shows the stale selection, so say
      // that the group went away rather than that none was chosen.
      if (!draftShareGroupName) {
        setPanelError(EXPLORER_LABELS.containerInfoChosenGroupUnavailableError);
        return;
      }

      await runContainerInfoShare({
        errorLabel: EXPLORER_LABELS.containerInfoShareGenericFailure,
        // The SDK refused to wrap for a group whose signed name is not the
        // label the user chose: say so, rather than a generic failure.
        errorLabelFor: (error) =>
          error instanceof GroupShareNameMismatchError
            ? EXPLORER_LABELS.containerInfoShareToGroupNameMismatch
            : null,
        failureLabel: EXPLORER_LABELS.containerInfoShareToGroupFailure,
        isCurrent: captureShareScope(),
        logError,
        optimisticGrant: {
          accessLevel: draftShareAccessLevel,
          subjectId: draftShareGroupId,
          subjectType: "group",
        },
        reloadContainerInfo,
        setIsSubmitting,
        setPanelError,
        share: () =>
          shareWithGroup(
            containerId,
            draftShareGroupId,
            draftShareAccessLevel,
            {
              expectedGroupName: draftShareGroupName,
            },
          ),
      });
    },
    [
      canShareContainer,
      captureShareScope,
      containerId,
      draftShareAccessLevel,
      draftShareGroupName,
      draftShareGroupId,
      isSubmitting,
      logError,
      reloadContainerInfo,
      setIsSubmitting,
      setPanelError,
      shareWithGroup,
    ],
  );
}

function userShareErrorLabel(error: unknown): string | null {
  if (error instanceof UnverifiedUserIdentityError) {
    return EXPLORER_LABELS.containerInfoShareToUserNeedsIdentityLink;
  }
  return isFolderKeyNotRenewedError(error)
    ? EXPLORER_LABELS.containerInfoShareToUserNeedsNewFolderKey
    : null;
}

// The SDK authenticates recipients through direct self/link trust or signed
// Members history for every permission. A directory row only selects a user.
export function useExplorerContainerInfoUserShare(
  params: ExplorerContainerInfoUserShareParams,
) {
  const {
    canShareContainer,
    containerId,
    isSubmitting,
    logError,
    reloadContainerInfo,
    setIsSubmitting,
    setPanelError,
    shareWithUser,
  } = params;
  const captureShareScope = useShareScopeGuard(params.shareScope, containerId);

  return useCallback(
    async (request: ExplorerContainerInfoUserShareRequest) => {
      if (isSubmitting || !canShareContainer) {
        return;
      }

      await runContainerInfoShare({
        errorLabel: request.failureLabel,
        errorLabelFor: userShareErrorLabel,
        failureLabel: request.failureLabel,
        isCurrent: captureShareScope(),
        logError,
        optimisticGrant: {
          accessLevel: request.accessLevel,
          subjectId: request.userId,
          subjectType: "user",
        },
        reloadContainerInfo,
        setIsSubmitting,
        setPanelError,
        share: () =>
          shareWithUser(containerId, request.userId, request.accessLevel),
      });
    },
    [
      canShareContainer,
      captureShareScope,
      containerId,
      isSubmitting,
      logError,
      reloadContainerInfo,
      setIsSubmitting,
      setPanelError,
      shareWithUser,
    ],
  );
}
