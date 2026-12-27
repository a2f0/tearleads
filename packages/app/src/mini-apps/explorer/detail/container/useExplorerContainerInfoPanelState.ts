import type {
  ContainerNode,
  ContainerShareAccessLevel,
  OrganizationDirectoryAndGroups,
} from "@tearleads/client-sdk";
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useState,
} from "react";
import type { LoadContainerInfo } from "../../../../stores/explorer/containerInfo";
import { EXPLORER_LABELS } from "../../labels";
import type { MiniAppWindowPosition } from "../../types";
import type { ExplorerAttributionUserLabelResolver } from "../attributionDisplay";
import {
  type ExplorerContainerInfoShareDraft,
  type ExplorerShareSubjectType,
  useExplorerContainerInfoGrantEditAction,
  useExplorerContainerInfoShareDraftState,
} from "../sharing/useContainerInfoShareDraft";
import {
  type ContainerInfoShareSubmitState,
  type ExplorerContainerInfoUserShareRequest,
  INITIAL_SHARE_SUBMIT_STATE,
  useExplorerContainerInfo,
  useExplorerContainerInfoGroupShare,
  useExplorerContainerInfoUserShare,
} from "./ExplorerContainerInfoState";
import {
  DEFAULT_SHARE_ACCESS_LEVEL,
  type ExplorerShareScope,
} from "./explorerContainerInfoStateHelpers";

export type { ExplorerContainerInfoShareDraft, ExplorerShareSubjectType };

export interface ExplorerContainerInfoPanelProps {
  canManageIcon: boolean;
  containerIcon: string | null;
  containerId: string;
  containerName: string | undefined;
  containerSyncStatus: string | null;
  containerNamesById: ReadonlyMap<string, string>;
  canShareContainer: boolean;
  canShareWithPeer: boolean;
  primaryDocumentSettings: ReactNode;
  loadContainerInfo: LoadContainerInfo;
  logError: (message: string | Error, cause?: unknown) => void;
  onOpenGrant: (
    grant: {
      containerId: string;
      subjectId: string;
      subjectType: "group" | "user";
    },
    position?: MiniAppWindowPosition,
  ) => void;
  online: boolean;
  readModelProjection?: OrganizationDirectoryAndGroups | null | undefined;
  readModelRevision?: number | undefined;
  readModelScope?: object | null | undefined;
  peerUserId: string | null;
  // Roster profile names for user principals; unresolved users show their ID.
  resolveUserLabel?: ExplorerAttributionUserLabelResolver | undefined;
  setContainerIcon: (
    containerId: string,
    icon: string | null,
  ) => Promise<ContainerNode | null>;
  shareWithGroup: (
    containerId: string,
    groupId: string,
    accessLevel: ContainerShareAccessLevel,
    options: { expectedGroupName: string },
  ) => Promise<boolean>;
  shareWithUser: (
    containerId: string,
    userId: string,
    accessLevel: ContainerShareAccessLevel,
  ) => Promise<boolean>;
  // The session the panel shares in; a share pending across a switch stops.
  shareScope: ExplorerShareScope;
}

export type ContainerInfoTabId =
  "general" | "icon" | "sharing" | "security" | "sync";

// The form submits whichever recipient kind is chosen; the demo peer button
// shares outside the form with the default permission.
function useExplorerContainerInfoShareSubmit(params: {
  accessLevel: ContainerShareAccessLevel;
  currentUserAccessLevel: ContainerShareAccessLevel | undefined;
  handleShareWithGroup: (event: FormEvent<HTMLFormElement>) => Promise<void>;
  onUserShareSuccess: () => void;
  peerUserId: string | null;
  setPanelError: (error: string | null) => void;
  shareWithUser: (
    request: ExplorerContainerInfoUserShareRequest,
  ) => Promise<void>;
  subjectType: ExplorerShareSubjectType;
  userId: string;
}) {
  const {
    accessLevel,
    currentUserAccessLevel,
    handleShareWithGroup,
    onUserShareSuccess,
    peerUserId,
    setPanelError,
    shareWithUser,
    subjectType,
    userId,
  } = params;
  const handleShare = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      if (subjectType === "group") {
        await handleShareWithGroup(event);
        return;
      }
      event.preventDefault();
      if (!userId) {
        setPanelError(EXPLORER_LABELS.containerInfoChooseUserError);
        return;
      }
      await shareWithUser({
        accessLevel,
        currentAccessLevel: currentUserAccessLevel,
        failureLabel:
          currentUserAccessLevel !== undefined
            ? EXPLORER_LABELS.containerInfoUpdateUserPermissionFailure
            : EXPLORER_LABELS.containerInfoShareToUserFailure,
        onSuccess: onUserShareSuccess,
        userId,
      });
    },
    [
      accessLevel,
      currentUserAccessLevel,
      handleShareWithGroup,
      onUserShareSuccess,
      setPanelError,
      shareWithUser,
      subjectType,
      userId,
    ],
  );
  const handleShareWithPeer = useCallback(() => {
    if (!peerUserId) {
      return;
    }
    void shareWithUser({
      accessLevel: DEFAULT_SHARE_ACCESS_LEVEL,
      failureLabel: EXPLORER_LABELS.containerInfoShareToPeerFailure,
      userId: peerUserId,
    });
  }, [peerUserId, shareWithUser]);
  return { handleShare, handleShareWithPeer };
}

function usePanelShareSubmissions(params: {
  draftState: ReturnType<typeof useExplorerContainerInfoShareDraftState>;
  infoState: ReturnType<typeof useExplorerContainerInfo>;
  isSubmitting: boolean;
  panelProps: ExplorerContainerInfoPanelProps;
  setSubmitState: (state: ContainerInfoShareSubmitState) => void;
}) {
  const { draftState, infoState, isSubmitting, panelProps, setSubmitState } =
    params;
  const shareParams = {
    canShareContainer: panelProps.canShareContainer,
    containerId: panelProps.containerId,
    isSubmitting,
    logError: panelProps.logError,
    reloadContainerInfo: infoState.reloadContainerInfo,
    setPanelError: infoState.setPanelError,
    setSubmitState,
    shareScope: panelProps.shareScope,
  };
  const handleShareWithGroup = useExplorerContainerInfoGroupShare({
    ...shareParams,
    currentAccessLevel: draftState.selectedGroupAccessLevel,
    draftShareAccessLevel: infoState.draftShareAccessLevel,
    draftShareGroupId: infoState.draftShareGroupId,
    // Bind the label displayed for the chosen id at submit time so what the
    // user sees and what the SDK verifies never diverge.
    draftShareGroupName: draftState.groupOptions.find(
      (group) => group.id === infoState.draftShareGroupId,
    )?.label,
    onSuccess: draftState.clearGroupDraftOnSuccess,
    shareWithGroup: panelProps.shareWithGroup,
  });
  const shareWithUser = useExplorerContainerInfoUserShare({
    ...shareParams,
    shareWithUser: panelProps.shareWithUser,
  });
  return useExplorerContainerInfoShareSubmit({
    accessLevel: infoState.draftShareAccessLevel,
    currentUserAccessLevel: draftState.selectedUserAccessLevel,
    handleShareWithGroup,
    onUserShareSuccess: draftState.clearUserDraftOnSuccess,
    peerUserId: panelProps.peerUserId,
    setPanelError: infoState.setPanelError,
    shareWithUser,
    subjectType: draftState.userDraft.subjectType,
    userId: draftState.userDraft.userId,
  });
}

export function useExplorerContainerInfoPanelState(
  params: ExplorerContainerInfoPanelProps,
) {
  const { containerId } = params;
  const [activeTab, setActiveTab] = useState<ContainerInfoTabId>("general");
  const infoState = useExplorerContainerInfo({
    containerId,
    loadContainerInfo: params.loadContainerInfo,
    online: params.online,
    organizationReadModelProjection: params.readModelProjection,
    organizationReadModelRevision: params.readModelRevision,
    organizationReadModelScope: params.readModelScope,
    reloadToken: params.containerSyncStatus,
  });
  const [submitState, setSubmitState] = useState<ContainerInfoShareSubmitState>(
    INITIAL_SHARE_SUBMIT_STATE,
  );
  const isSubmitting = submitState.status === "submitting";
  const draftState = useExplorerContainerInfoShareDraftState({
    containerId,
    draftShareAccessLevel: infoState.draftShareAccessLevel,
    draftShareGroupId: infoState.draftShareGroupId,
    readModelProjection: params.readModelProjection,
    remoteInfo: infoState.containerInfo?.remoteInfo,
    resolveUserLabel: params.resolveUserLabel,
    setDraftShareAccessLevel: infoState.setDraftShareAccessLevel,
    setDraftShareGroupId: infoState.setDraftShareGroupId,
  });
  const grantEdit = useExplorerContainerInfoGrantEditAction({
    canShareContainer: params.canShareContainer,
    groupOptions: draftState.groupOptions,
    isSubmitting,
    setDraftShareAccessLevel: infoState.setDraftShareAccessLevel,
    setDraftShareGroupId: infoState.setDraftShareGroupId,
    setPanelError: infoState.setPanelError,
    setSubjectType: draftState.userDraft.setSubjectType,
    setUserId: draftState.userDraft.setUserId,
    userOptions: draftState.userDraft.userOptions,
  });
  const submissions = usePanelShareSubmissions({
    draftState,
    infoState,
    isSubmitting,
    panelProps: params,
    setSubmitState,
  });

  useEffect(() => {
    setActiveTab("general");
  }, [containerId]);

  const shareDraft: ExplorerContainerInfoShareDraft = {
    accessLevel: infoState.draftShareAccessLevel,
    canChangeGrantPermission: grantEdit.canChangeGrantPermission,
    groupId: infoState.draftShareGroupId,
    groupOptions: draftState.groupOptions,
    isUnchangedGrant: draftState.isUnchangedGrant,
    isUpdatingGrant: draftState.isUpdatingGrant,
    onChangeGrantPermission: grantEdit.handleStartChangePermission,
    permissionSelectRef: grantEdit.permissionSelectRef,
    setAccessLevel: infoState.setDraftShareAccessLevel,
    setGroupId: draftState.selectGroupId,
    setSubjectType: draftState.selectSubjectType,
    setUserId: draftState.selectUserId,
    subjectType: draftState.userDraft.subjectType,
    userId: draftState.userDraft.userId,
    userOptions: draftState.userDraft.userOptions,
  };

  return {
    activeTab,
    containerInfo: infoState.containerInfo,
    containerInfoError: infoState.containerInfoError,
    handleShare: submissions.handleShare,
    handleShareWithPeer: submissions.handleShareWithPeer,
    isLoadingContainerInfo: infoState.isLoadingContainerInfo,
    isSubmitting,
    panelError: infoState.panelError,
    setActiveTab,
    setPanelError: infoState.setPanelError,
    shareDraft,
    submitState,
  };
}
