import type {
  ContainerInfo,
  ContainerShareAccessLevel,
  OrganizationDirectoryAndGroups,
} from "@tearleads/client-sdk";
import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { MiniAppSelectMenuOption } from "../../../../components/mini-app/controls/MiniAppSelectMenuState";
import type { ExplorerAttributionUserLabelResolver } from "../attributionDisplay";
import {
  DEFAULT_SHARE_ACCESS_LEVEL,
  type ExplorerContainerInfoGrant,
  useShareRecipientPick,
} from "../container/explorerContainerInfoStateHelpers";
import {
  canChangeGrantRowPermission,
  type ExplorerContainerInfoGrantRowItem,
  findDirectContainerGrant,
  getShareableGroupOptions,
  getShareableUserOptions,
} from "./containerInfoShareTargets";

export type ExplorerShareSubjectType =
  ExplorerContainerInfoGrant["subjectType"];

/** The share / change-permission form's choices, handed down as one unit. */
export interface ExplorerContainerInfoShareDraft {
  accessLevel: ContainerShareAccessLevel;
  canChangeGrantPermission: (
    grant: ExplorerContainerInfoGrantRowItem,
  ) => boolean;
  groupId: string;
  groupOptions: ReadonlyArray<MiniAppSelectMenuOption>;
  isUnchangedGrant: boolean;
  isUpdatingGrant: boolean;
  onChangeGrantPermission: (grant: ExplorerContainerInfoGrantRowItem) => void;
  permissionSelectRef: RefObject<HTMLButtonElement | null>;
  setAccessLevel: (value: ContainerShareAccessLevel) => void;
  setGroupId: (value: string) => void;
  setSubjectType: (value: ExplorerShareSubjectType) => void;
  setUserId: (value: string) => void;
  subjectType: ExplorerShareSubjectType;
  userId: string;
  userOptions: ReadonlyArray<MiniAppSelectMenuOption>;
}

// The recipient kind and user pick. No user is preselected, and a pick who
// leaves the roster clears instead of falling to another member, so a user
// share always names the person who was chosen.
function useExplorerContainerInfoUserDraft(params: {
  containerId: string;
  readModelProjection: OrganizationDirectoryAndGroups | null | undefined;
  remoteInfo: ContainerInfo["remoteInfo"] | undefined;
  resolveUserLabel: ExplorerAttributionUserLabelResolver | undefined;
}) {
  const [subjectType, setSubjectType] =
    useState<ExplorerShareSubjectType>("group");
  const userOptions = getShareableUserOptions(
    params.remoteInfo,
    params.readModelProjection,
    params.resolveUserLabel,
  );
  const [userId, setUserId] = useShareRecipientPick(
    params.remoteInfo && params.readModelProjection
      ? userOptions.map((option) => option.id)
      : null,
  );

  useEffect(() => {
    setSubjectType("group");
    setUserId("");
  }, [params.containerId, setUserId]);

  return { setSubjectType, setUserId, subjectType, userId, userOptions };
}

function useRecipientPickHandlers(params: {
  remoteInfo: ContainerInfo["remoteInfo"] | undefined;
  selectedGroupDirectGrant: ExplorerContainerInfoGrant | undefined;
  selectedUserDirectGrant: ExplorerContainerInfoGrant | undefined;
  setDraftShareAccessLevel: (value: ContainerShareAccessLevel) => void;
  setDraftShareGroupId: (value: string) => void;
  setSubjectType: (value: ExplorerShareSubjectType) => void;
  setUserId: (value: string) => void;
}) {
  const {
    remoteInfo,
    selectedGroupDirectGrant,
    selectedUserDirectGrant,
    setDraftShareAccessLevel,
    setDraftShareGroupId,
    setSubjectType,
    setUserId,
  } = params;

  const syncExistingAccessLevel = useCallback(
    (subjectType: ExplorerShareSubjectType, subjectId: string) => {
      const existing =
        remoteInfo && subjectId
          ? findDirectContainerGrant(remoteInfo, subjectType, subjectId)
          : undefined;
      if (existing) setDraftShareAccessLevel(existing.accessLevel);
    },
    [remoteInfo, setDraftShareAccessLevel],
  );
  const selectGroupId = useCallback(
    (groupId: string) => {
      setDraftShareGroupId(groupId);
      syncExistingAccessLevel("group", groupId);
    },
    [setDraftShareGroupId, syncExistingAccessLevel],
  );
  const selectUserId = useCallback(
    (userId: string) => {
      setUserId(userId);
      syncExistingAccessLevel("user", userId);
    },
    [setUserId, syncExistingAccessLevel],
  );
  const selectSubjectType = useCallback(
    (nextType: ExplorerShareSubjectType) => {
      setSubjectType(nextType);
      const existing =
        nextType === "group"
          ? selectedGroupDirectGrant
          : selectedUserDirectGrant;
      if (existing) setDraftShareAccessLevel(existing.accessLevel);
    },
    [
      selectedGroupDirectGrant,
      selectedUserDirectGrant,
      setDraftShareAccessLevel,
      setSubjectType,
    ],
  );
  const clearGroupDraftOnSuccess = useCallback(() => {
    setDraftShareGroupId("");
    setDraftShareAccessLevel(DEFAULT_SHARE_ACCESS_LEVEL);
  }, [setDraftShareAccessLevel, setDraftShareGroupId]);
  const clearUserDraftOnSuccess = useCallback(() => {
    setUserId("");
    setDraftShareAccessLevel(DEFAULT_SHARE_ACCESS_LEVEL);
  }, [setDraftShareAccessLevel, setUserId]);

  return {
    clearGroupDraftOnSuccess,
    clearUserDraftOnSuccess,
    selectGroupId,
    selectSubjectType,
    selectUserId,
  };
}

export function useExplorerContainerInfoShareDraftState(params: {
  containerId: string;
  draftShareAccessLevel: ContainerShareAccessLevel;
  draftShareGroupId: string;
  readModelProjection: OrganizationDirectoryAndGroups | null | undefined;
  remoteInfo: ContainerInfo["remoteInfo"] | undefined;
  resolveUserLabel: ExplorerAttributionUserLabelResolver | undefined;
  setDraftShareAccessLevel: (value: ContainerShareAccessLevel) => void;
  setDraftShareGroupId: (value: string) => void;
}) {
  const { draftShareAccessLevel, draftShareGroupId, remoteInfo } = params;
  const groupOptions = getShareableGroupOptions(
    remoteInfo,
    params.readModelProjection?.memberGroupId,
  );
  const userDraft = useExplorerContainerInfoUserDraft({
    containerId: params.containerId,
    readModelProjection: params.readModelProjection,
    remoteInfo,
    resolveUserLabel: params.resolveUserLabel,
  });
  const selectedGroupDirectGrant =
    remoteInfo && draftShareGroupId
      ? findDirectContainerGrant(remoteInfo, "group", draftShareGroupId)
      : undefined;
  const selectedUserDirectGrant =
    remoteInfo && userDraft.userId
      ? findDirectContainerGrant(remoteInfo, "user", userDraft.userId)
      : undefined;
  const selectedDirectGrant =
    userDraft.subjectType === "group"
      ? selectedGroupDirectGrant
      : selectedUserDirectGrant;
  const handlers = useRecipientPickHandlers({
    remoteInfo,
    selectedGroupDirectGrant,
    selectedUserDirectGrant,
    setDraftShareAccessLevel: params.setDraftShareAccessLevel,
    setDraftShareGroupId: params.setDraftShareGroupId,
    setSubjectType: userDraft.setSubjectType,
    setUserId: userDraft.setUserId,
  });

  return {
    ...handlers,
    groupOptions,
    isUnchangedGrant:
      selectedDirectGrant?.accessLevel === draftShareAccessLevel,
    isUpdatingGrant: selectedDirectGrant !== undefined,
    selectedGroupAccessLevel: selectedGroupDirectGrant?.accessLevel,
    selectedUserAccessLevel: selectedUserDirectGrant?.accessLevel,
    userDraft,
  };
}

export function useExplorerContainerInfoGrantEditAction(params: {
  canShareContainer: boolean;
  groupOptions: ReadonlyArray<MiniAppSelectMenuOption>;
  isSubmitting: boolean;
  setDraftShareAccessLevel: (value: ContainerShareAccessLevel) => void;
  setDraftShareGroupId: (value: string) => void;
  setPanelError: (error: string | null) => void;
  setSubjectType: (value: ExplorerShareSubjectType) => void;
  setUserId: (value: string) => void;
  userOptions: ReadonlyArray<MiniAppSelectMenuOption>;
}) {
  const {
    canShareContainer,
    groupOptions,
    isSubmitting,
    setDraftShareAccessLevel,
    setDraftShareGroupId,
    setPanelError,
    setSubjectType,
    setUserId,
    userOptions,
  } = params;
  const permissionSelectRef = useRef<HTMLButtonElement | null>(null);
  const [permissionFocusNonce, setPermissionFocusNonce] = useState(0);
  const shareableGroupIds = useMemo(
    () => new Set(groupOptions.map((option) => option.id)),
    [groupOptions],
  );
  const shareableUserIds = useMemo(
    () => new Set(userOptions.map((option) => option.id)),
    [userOptions],
  );
  const canChangeGrantPermission = useCallback(
    (grant: ExplorerContainerInfoGrantRowItem) =>
      canShareContainer &&
      !isSubmitting &&
      canChangeGrantRowPermission({
        grant,
        shareableGroupIds,
        shareableUserIds,
      }),
    [canShareContainer, isSubmitting, shareableGroupIds, shareableUserIds],
  );
  const handleStartChangePermission = useCallback(
    (grant: ExplorerContainerInfoGrantRowItem) => {
      setPanelError(null);
      setSubjectType(grant.subjectType);
      if (grant.subjectType === "group") {
        setDraftShareGroupId(grant.subjectId);
      } else {
        setUserId(grant.subjectId);
      }
      setDraftShareAccessLevel(grant.accessLevel);
      setPermissionFocusNonce((nonce) => nonce + 1);
    },
    [
      setDraftShareAccessLevel,
      setDraftShareGroupId,
      setPanelError,
      setSubjectType,
      setUserId,
    ],
  );

  useEffect(() => {
    if (permissionFocusNonce > 0) {
      permissionSelectRef.current?.focus();
    }
  }, [permissionFocusNonce]);

  return {
    canChangeGrantPermission,
    handleStartChangePermission,
    permissionSelectRef,
  };
}
