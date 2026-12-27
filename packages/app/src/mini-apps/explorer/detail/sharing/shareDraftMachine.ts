import type { ContainerShareAccessLevel } from "@tearleads/client-sdk";
import {
  DEFAULT_SHARE_ACCESS_LEVEL,
  type ExplorerContainerInfoGrant,
} from "../container/explorerContainerInfoStateHelpers";

export type ExplorerShareSubjectType =
  ExplorerContainerInfoGrant["subjectType"];

export type ContainerInfoShareDraftState =
  | {
      readonly newAccessLevel: ContainerShareAccessLevel;
      readonly status: "empty";
      readonly subjectType: ExplorerShareSubjectType;
    }
  | {
      readonly newAccessLevel: ContainerShareAccessLevel;
      readonly recipientId: string;
      readonly status: "new";
      readonly subjectType: ExplorerShareSubjectType;
    }
  | {
      /** `null` until the user edits Permission, so it tracks the live grant. */
      readonly chosenAccessLevel: ContainerShareAccessLevel | null;
      readonly newAccessLevel: ContainerShareAccessLevel;
      readonly recipientId: string;
      readonly status: "editing";
      readonly subjectType: ExplorerShareSubjectType;
    };

export type ContainerInfoShareDraftEvent =
  | { readonly type: "reset" }
  | { readonly type: "clearAfterSubmit" }
  | {
      readonly subjectType: ExplorerShareSubjectType;
      readonly type: "setSubjectType";
    }
  | {
      readonly accessLevel: ContainerShareAccessLevel;
      readonly type: "setAccessLevel";
    }
  | {
      readonly hasDirectGrant: boolean;
      readonly recipientId: string;
      readonly subjectType: ExplorerShareSubjectType;
      readonly type: "pickRecipient";
    }
  | {
      readonly recipientId: string;
      readonly subjectType: ExplorerShareSubjectType;
      readonly type: "startEditGrant";
    }
  | {
      readonly directGrantLevel: ContainerShareAccessLevel | undefined;
      /** `null` while shareable targets are not loaded yet. */
      readonly isRecipientShareable: boolean | null;
      readonly type: "reconcile";
    };

export const INITIAL_SHARE_DRAFT_STATE: ContainerInfoShareDraftState = {
  newAccessLevel: DEFAULT_SHARE_ACCESS_LEVEL,
  status: "empty",
  subjectType: "group",
};

function emptyDraft(
  subjectType: ExplorerShareSubjectType,
  newAccessLevel: ContainerShareAccessLevel,
): ContainerInfoShareDraftState {
  return { newAccessLevel, status: "empty", subjectType };
}

function reconcileDraft(
  state: ContainerInfoShareDraftState,
  isRecipientShareable: boolean | null,
  directGrantLevel: ContainerShareAccessLevel | undefined,
): ContainerInfoShareDraftState {
  if (state.status === "empty" || isRecipientShareable === null) {
    return state;
  }
  if (!isRecipientShareable) {
    return emptyDraft(state.subjectType, state.newAccessLevel);
  }
  // Never silently turn a New Share into an edit, or an edit of a revoked
  // grant back into a New Share.
  if (state.status === "new" && directGrantLevel !== undefined) {
    return emptyDraft(state.subjectType, state.newAccessLevel);
  }
  if (state.status === "editing" && directGrantLevel === undefined) {
    return emptyDraft(state.subjectType, state.newAccessLevel);
  }
  return state;
}

export function transitionShareDraft(
  state: ContainerInfoShareDraftState,
  event: ContainerInfoShareDraftEvent,
): ContainerInfoShareDraftState {
  switch (event.type) {
    case "reset":
      return INITIAL_SHARE_DRAFT_STATE;
    case "clearAfterSubmit":
      return emptyDraft(state.subjectType, DEFAULT_SHARE_ACCESS_LEVEL);
    case "setSubjectType":
      return event.subjectType === state.subjectType
        ? state
        : emptyDraft(event.subjectType, state.newAccessLevel);
    case "setAccessLevel":
      return state.status === "editing"
        ? { ...state, chosenAccessLevel: event.accessLevel }
        : { ...state, newAccessLevel: event.accessLevel };
    case "pickRecipient":
      if (!event.recipientId) {
        return emptyDraft(event.subjectType, state.newAccessLevel);
      }
      return event.hasDirectGrant
        ? {
            chosenAccessLevel: null,
            newAccessLevel: state.newAccessLevel,
            recipientId: event.recipientId,
            status: "editing",
            subjectType: event.subjectType,
          }
        : {
            newAccessLevel: state.newAccessLevel,
            recipientId: event.recipientId,
            status: "new",
            subjectType: event.subjectType,
          };
    case "startEditGrant":
      return {
        chosenAccessLevel: null,
        newAccessLevel: state.newAccessLevel,
        recipientId: event.recipientId,
        status: "editing",
        subjectType: event.subjectType,
      };
    case "reconcile":
      return reconcileDraft(
        state,
        event.isRecipientShareable,
        event.directGrantLevel,
      );
  }
}

export function resolveShareDraftView(
  state: ContainerInfoShareDraftState,
  liveDirectGrantLevel: ContainerShareAccessLevel | undefined,
) {
  const isEditing =
    state.status === "editing" && liveDirectGrantLevel !== undefined;
  const accessLevel: ContainerShareAccessLevel = isEditing
    ? (state.chosenAccessLevel ?? liveDirectGrantLevel)
    : state.newAccessLevel;
  const recipientId = state.status === "empty" ? "" : state.recipientId;
  return {
    accessLevel,
    currentGroupAccessLevel:
      isEditing && state.subjectType === "group"
        ? liveDirectGrantLevel
        : undefined,
    currentUserAccessLevel:
      isEditing && state.subjectType === "user"
        ? liveDirectGrantLevel
        : undefined,
    groupId: state.subjectType === "group" ? recipientId : "",
    isUnchangedGrant: isEditing && accessLevel === liveDirectGrantLevel,
    isUpdatingGrant: isEditing,
    subjectType: state.subjectType,
    userId: state.subjectType === "user" ? recipientId : "",
  };
}
