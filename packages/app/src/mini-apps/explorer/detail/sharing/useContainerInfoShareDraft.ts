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
  useReducer,
  useRef,
  useState,
} from "react";
import type { MiniAppSelectMenuOption } from "../../../../components/mini-app/controls/MiniAppSelectMenuState";
import type { ExplorerAttributionUserLabelResolver } from "../attributionDisplay";
import {
  canChangeGrantRowPermission,
  type ExplorerContainerInfoGrantRowItem,
  findDirectContainerGrant,
  getShareableGroupOptions,
  getShareableUserOptions,
} from "./containerInfoShareTargets";
import {
  type ContainerInfoShareDraftState,
  createInitialScopedShareDraft,
  type ExplorerShareSubjectType,
  resolveShareDraftView,
  type ScopedShareDraftEvent,
  sameShareDraftScopeKey,
  transitionScopedShareDraft,
} from "./shareDraftMachine";

export type { ExplorerShareSubjectType };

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

function useShareOptionSets(params: {
  readModelProjection: OrganizationDirectoryAndGroups | null | undefined;
  remoteInfo: ContainerInfo["remoteInfo"] | undefined;
  resolveUserLabel: ExplorerAttributionUserLabelResolver | undefined;
}) {
  const { readModelProjection, remoteInfo, resolveUserLabel } = params;
  const groupOptions = useMemo(
    () => getShareableGroupOptions(remoteInfo),
    [remoteInfo],
  );
  const userOptions = useMemo(
    () =>
      getShareableUserOptions(
        remoteInfo,
        readModelProjection,
        resolveUserLabel,
      ),
    [readModelProjection, remoteInfo, resolveUserLabel],
  );
  const shareableGroupIds = useMemo(
    () => new Set(groupOptions.map((option) => option.id)),
    [groupOptions],
  );
  const shareableUserIds = useMemo(
    () => new Set(userOptions.map((option) => option.id)),
    [userOptions],
  );
  return { groupOptions, shareableGroupIds, shareableUserIds, userOptions };
}

function isPickedRecipientShareable(params: {
  draftState: ContainerInfoShareDraftState;
  readModelProjection: OrganizationDirectoryAndGroups | null | undefined;
  remoteInfo: ContainerInfo["remoteInfo"] | undefined;
  shareableGroupIds: ReadonlySet<string>;
  shareableUserIds: ReadonlySet<string>;
}): boolean | null {
  const { draftState, readModelProjection, remoteInfo } = params;
  if (draftState.status === "empty" || !remoteInfo) {
    return null;
  }
  if (draftState.subjectType === "group") {
    return params.shareableGroupIds.has(draftState.recipientId);
  }
  return readModelProjection
    ? params.shareableUserIds.has(draftState.recipientId)
    : null;
}

function useReconciledShareDraft(params: {
  containerId: string;
  readModelProjection: OrganizationDirectoryAndGroups | null | undefined;
  readModelScope: object | null | undefined;
  remoteInfo: ContainerInfo["remoteInfo"] | undefined;
  shareableGroupIds: ReadonlySet<string>;
  shareableUserIds: ReadonlySet<string>;
}) {
  const { containerId, readModelScope, remoteInfo } = params;
  const currentKey = { containerId, readModelScope };
  const [scoped, dispatch] = useReducer(
    transitionScopedShareDraft,
    currentKey,
    createInitialScopedShareDraft,
  );
  // Keep the reset key inside reducer state (never a render-mutated ref) so a
  // discarded concurrent render cannot swallow a folder or scope reset.
  const scopeChanged = !sameShareDraftScopeKey(scoped.key, currentKey);
  const activeScoped = scopeChanged
    ? transitionScopedShareDraft(scoped, { key: currentKey, type: "syncScope" })
    : scoped;
  if (scopeChanged) {
    dispatch({ key: currentKey, type: "syncScope" });
  }

  const liveDirectGrantLevel =
    activeScoped.draft.status !== "empty" && remoteInfo
      ? findDirectContainerGrant(
          remoteInfo,
          activeScoped.draft.subjectType,
          activeScoped.draft.recipientId,
        )?.accessLevel
      : undefined;
  const reconcileEvent = {
    directGrantLevel: liveDirectGrantLevel,
    isRecipientShareable: isPickedRecipientShareable({
      draftState: activeScoped.draft,
      readModelProjection: params.readModelProjection,
      remoteInfo,
      shareableGroupIds: params.shareableGroupIds,
      shareableUserIds: params.shareableUserIds,
    }),
    type: "reconcile",
  } as const;
  const reconciled = transitionScopedShareDraft(activeScoped, reconcileEvent);
  if (reconciled !== activeScoped) {
    dispatch(reconcileEvent);
  }
  return { dispatch, effectiveState: reconciled.draft, liveDirectGrantLevel };
}

function useShareDraftActions(params: {
  canShareContainer: boolean;
  dispatch: (event: ScopedShareDraftEvent) => void;
  isSubmitting: boolean;
  remoteInfo: ContainerInfo["remoteInfo"] | undefined;
  setPanelError: (error: string | null) => void;
  setPermissionFocusNonce: (updater: (nonce: number) => number) => void;
  shareableGroupIds: ReadonlySet<string>;
  shareableUserIds: ReadonlySet<string>;
}) {
  const {
    canShareContainer,
    dispatch,
    isSubmitting,
    remoteInfo,
    setPanelError,
    setPermissionFocusNonce,
    shareableGroupIds,
    shareableUserIds,
  } = params;
  const pickRecipient = useCallback(
    (subjectType: ExplorerShareSubjectType, recipientId: string) => {
      const hasDirectGrant = Boolean(
        remoteInfo &&
          recipientId &&
          findDirectContainerGrant(remoteInfo, subjectType, recipientId),
      );
      dispatch({
        hasDirectGrant,
        recipientId,
        subjectType,
        type: "pickRecipient",
      });
    },
    [dispatch, remoteInfo],
  );
  const setGroupId = useCallback(
    (recipientId: string) => pickRecipient("group", recipientId),
    [pickRecipient],
  );
  const setUserId = useCallback(
    (recipientId: string) => pickRecipient("user", recipientId),
    [pickRecipient],
  );
  const setSubjectType = useCallback(
    (subjectType: ExplorerShareSubjectType) =>
      dispatch({ subjectType, type: "setSubjectType" }),
    [dispatch],
  );
  const setAccessLevel = useCallback(
    (accessLevel: ContainerShareAccessLevel) =>
      dispatch({ accessLevel, type: "setAccessLevel" }),
    [dispatch],
  );
  const clearAfterSubmit = useCallback(
    () => dispatch({ type: "clearAfterSubmit" }),
    [dispatch],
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
  const onChangeGrantPermission = useCallback(
    (grant: ExplorerContainerInfoGrantRowItem) => {
      setPanelError(null);
      dispatch({
        recipientId: grant.subjectId,
        subjectType: grant.subjectType,
        type: "startEditGrant",
      });
      setPermissionFocusNonce((nonce) => nonce + 1);
    },
    [dispatch, setPanelError, setPermissionFocusNonce],
  );

  return {
    canChangeGrantPermission,
    clearAfterSubmit,
    onChangeGrantPermission,
    setAccessLevel,
    setGroupId,
    setSubjectType,
    setUserId,
  };
}

export function useExplorerContainerInfoShareDraftState(params: {
  canShareContainer: boolean;
  containerId: string;
  isSubmitting: boolean;
  readModelProjection: OrganizationDirectoryAndGroups | null | undefined;
  readModelScope: object | null | undefined;
  remoteInfo: ContainerInfo["remoteInfo"] | undefined;
  resolveUserLabel: ExplorerAttributionUserLabelResolver | undefined;
  setPanelError: (error: string | null) => void;
}) {
  const { groupOptions, shareableGroupIds, shareableUserIds, userOptions } =
    useShareOptionSets(params);
  const { dispatch, effectiveState, liveDirectGrantLevel } =
    useReconciledShareDraft({
      containerId: params.containerId,
      readModelProjection: params.readModelProjection,
      readModelScope: params.readModelScope,
      remoteInfo: params.remoteInfo,
      shareableGroupIds,
      shareableUserIds,
    });
  const permissionSelectRef = useRef<HTMLButtonElement | null>(null);
  const [permissionFocusNonce, setPermissionFocusNonce] = useState(0);

  useEffect(() => {
    if (permissionFocusNonce > 0) {
      permissionSelectRef.current?.focus();
    }
  }, [permissionFocusNonce]);

  const actions = useShareDraftActions({
    canShareContainer: params.canShareContainer,
    dispatch,
    isSubmitting: params.isSubmitting,
    remoteInfo: params.remoteInfo,
    setPanelError: params.setPanelError,
    setPermissionFocusNonce,
    shareableGroupIds,
    shareableUserIds,
  });

  const view = resolveShareDraftView(effectiveState, liveDirectGrantLevel);
  const shareDraft: ExplorerContainerInfoShareDraft = {
    accessLevel: view.accessLevel,
    canChangeGrantPermission: actions.canChangeGrantPermission,
    groupId: view.groupId,
    groupOptions,
    isUnchangedGrant: view.isUnchangedGrant,
    isUpdatingGrant: view.isUpdatingGrant,
    onChangeGrantPermission: actions.onChangeGrantPermission,
    permissionSelectRef,
    setAccessLevel: actions.setAccessLevel,
    setGroupId: actions.setGroupId,
    setSubjectType: actions.setSubjectType,
    setUserId: actions.setUserId,
    subjectType: view.subjectType,
    userId: view.userId,
    userOptions,
  };

  return {
    clearAfterSubmit: actions.clearAfterSubmit,
    currentGroupAccessLevel: view.currentGroupAccessLevel,
    currentUserAccessLevel: view.currentUserAccessLevel,
    shareDraft,
  };
}
