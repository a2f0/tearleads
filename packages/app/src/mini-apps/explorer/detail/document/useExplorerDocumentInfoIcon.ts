import type {
  DocumentInfo,
  DocumentSummary,
  StoredDocumentKind,
} from "@tearleads/client-sdk";
import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import { getDocumentPhotoCapability } from "../../../../document-types/registry";
import type { DocumentAvatarSource } from "../../../../document-types/shared/avatar/documentAvatarSource";
import type { SetExplorerDocumentIcon } from "../../../../stores/explorer/useSetExplorerDocumentIcon";
import { useDocumentRowAvatarUrls } from "../../../shared/explorer-items/documentAvatar";
import {
  getDocumentTypeDefaultIconSlug,
  toSelectableDocumentIconSlug,
  toStoredDocumentIcon,
} from "../../../shared/explorer-items/documentIcons";
import { canWriteDocumentSummary } from "../../model/containerRules";

type SavedIconOverrideState =
  | { readonly status: "idle" }
  | {
      readonly baseStoredIcon: string | null;
      readonly icon: string | null;
      readonly requestId: number;
      readonly status: "override";
    };

type SavedIconOverrideEvent =
  | { readonly type: "reset" }
  | {
      readonly baseStoredIcon: string | null;
      readonly currentStoredIcon: string | null;
      readonly icon: string | null;
      readonly requestId: number;
      readonly type: "commit";
    }
  | { readonly storedIcon: string | null; readonly type: "sync-stored" };

const INITIAL_OVERRIDE_STATE: SavedIconOverrideState = { status: "idle" };

function transitionSavedIconOverride(
  state: SavedIconOverrideState,
  event: SavedIconOverrideEvent,
): SavedIconOverrideState {
  switch (event.type) {
    case "reset":
      return INITIAL_OVERRIDE_STATE;
    case "commit":
      if (
        event.currentStoredIcon === event.icon ||
        event.currentStoredIcon !== event.baseStoredIcon
      ) {
        return INITIAL_OVERRIDE_STATE;
      }
      return {
        baseStoredIcon: event.baseStoredIcon,
        icon: event.icon,
        requestId: event.requestId,
        status: "override",
      };
    case "sync-stored":
      if (
        state.status === "override" &&
        (event.storedIcon === state.icon ||
          event.storedIcon !== state.baseStoredIcon)
      ) {
        return INITIAL_OVERRIDE_STATE;
      }
      return state;
  }
}

function useSavedIconOverrideState(localId: string, storedIcon: string | null) {
  const [overrideState, dispatchOverride] = useReducer(
    transitionSavedIconOverride,
    INITIAL_OVERRIDE_STATE,
  );
  const requestIdRef = useRef(0);
  const storedIconRef = useRef(storedIcon);
  storedIconRef.current = storedIcon;

  useEffect(() => {
    void localId;
    requestIdRef.current += 1;
    dispatchOverride({ type: "reset" });
  }, [localId]);

  useEffect(() => {
    dispatchOverride({ storedIcon, type: "sync-stored" });
  }, [storedIcon]);

  const beginRequest = useCallback(() => {
    requestIdRef.current += 1;
    return {
      baseStoredIcon: storedIconRef.current,
      requestId: requestIdRef.current,
    };
  }, []);

  const commitIfCurrent = useCallback(
    (input: {
      readonly baseStoredIcon: string | null;
      readonly icon: string | null;
      readonly requestId: number;
    }) => {
      if (requestIdRef.current !== input.requestId) return;
      dispatchOverride({
        baseStoredIcon: input.baseStoredIcon,
        currentStoredIcon: storedIconRef.current,
        icon: input.icon,
        requestId: input.requestId,
        type: "commit",
      });
    },
    [],
  );

  return {
    beginRequest,
    commitIfCurrent,
    effectiveIcon:
      overrideState.status === "override" ? overrideState.icon : storedIcon,
  };
}

export function useExplorerDocumentInfoIcon(params: {
  readonly activeContainerId: string | null;
  readonly containerId: string;
  readonly documentAvatarSource?: DocumentAvatarSource | null | undefined;
  readonly documentInfo: DocumentInfo | null;
  readonly documentKind: StoredDocumentKind;
  readonly documentSummary: DocumentSummary | null;
  readonly isContainerReadOnly?:
    | ((containerId: string | null) => boolean)
    | undefined;
  readonly localId: string;
  readonly setDocumentIcon?: SetExplorerDocumentIcon | undefined;
}) {
  const {
    activeContainerId,
    containerId,
    documentAvatarSource = null,
    documentInfo,
    documentKind,
    documentSummary,
    isContainerReadOnly,
    localId,
    setDocumentIcon,
  } = params;
  const avatarRows = useMemo(
    () => [{ documentKind, localId }],
    [documentKind, localId],
  );
  const avatarUrlByLocalId = useDocumentRowAvatarUrls(
    documentAvatarSource,
    avatarRows,
  );
  const photoCapability = getDocumentPhotoCapability(documentKind);
  const avatarUrl = photoCapability ? avatarUrlByLocalId[localId] : undefined;
  const storedIcon =
    documentSummary?.icon !== undefined
      ? documentSummary.icon
      : (documentInfo?.local.icon ?? null);
  const { beginRequest, commitIfCurrent, effectiveIcon } =
    useSavedIconOverrideState(localId, storedIcon);
  const isReadOnly =
    isContainerReadOnly?.(activeContainerId ?? containerId) ?? false;
  const canManageIcon =
    Boolean(setDocumentIcon) &&
    canWriteDocumentSummary(documentSummary) &&
    !isReadOnly;

  const handleSelectIcon = useCallback(
    async (slug: string): Promise<boolean> => {
      if (!setDocumentIcon) return false;
      const { baseStoredIcon, requestId } = beginRequest();
      const result = await setDocumentIcon({
        containerId: activeContainerId ?? containerId,
        documentId:
          documentSummary?.documentId ?? documentInfo?.local.documentId ?? null,
        documentKind,
        icon: toStoredDocumentIcon(documentKind, slug),
        localId,
      });
      if (!result.saved) return false;
      commitIfCurrent({ baseStoredIcon, icon: result.icon, requestId });
      return true;
    },
    [
      activeContainerId,
      beginRequest,
      commitIfCurrent,
      containerId,
      documentInfo?.local.documentId,
      documentKind,
      documentSummary?.documentId,
      localId,
      setDocumentIcon,
    ],
  );

  return {
    avatarFallbackIcon: photoCapability?.avatarFallbackIcon ?? null,
    avatarUrl,
    canManageIcon,
    defaultIconSlug: getDocumentTypeDefaultIconSlug(documentKind),
    effectiveIcon,
    handleSelectIcon,
    hasAvatar: Boolean(avatarUrl),
    selectedIconSlug: toSelectableDocumentIconSlug(documentKind, effectiveIcon),
  };
}
