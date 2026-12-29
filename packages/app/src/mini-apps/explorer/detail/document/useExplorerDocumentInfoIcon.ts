import type {
  BlobStore,
  DocumentInfo,
  DocumentSummary,
  StoredDocumentKind,
} from "@tearleads/client-sdk";
import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import { normalizeStoredIcon } from "../../../../components/icons/storedIcon";
import {
  getDocumentPhotoCapability,
  getDocumentTypeIcon,
} from "../../../../document-types/registry";
import { useListedDocumentAvatarUrls } from "../../../../document-types/shared/avatar/useListedDocumentAvatarUrls";
import type { SetExplorerDocumentIcon } from "../../../../stores/explorer/useSetExplorerDocumentIcon";
import { isThumbnailDocumentKind } from "../../../shared/explorer-items/documentAvatar";
import { canWriteDocumentSummary } from "../../model/containerRules";
import {
  INITIAL_SAVED_ICON_OVERRIDE_STATE,
  transitionSavedIconOverride,
} from "../savedIconOverrideMachine";

function useSavedIconOverrideState(localId: string, storedIcon: string | null) {
  const [overrideState, dispatchOverride] = useReducer(
    transitionSavedIconOverride,
    INITIAL_SAVED_ICON_OVERRIDE_STATE,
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
  /** Where the avatar loads from; the running client's store when absent. */
  readonly avatarBlobStore?: BlobStore | null | undefined;
  readonly containerId: string;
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
    documentInfo,
    documentKind,
    documentSummary,
    isContainerReadOnly,
    localId,
    setDocumentIcon,
  } = params;
  // The panel's own info, once loaded, is current; a list's summary may be
  // older, or (from the documents facade) carry no avatar at all.
  const summaryAvatar = documentInfo
    ? documentInfo.local.avatar
    : documentSummary?.avatar;
  const avatarRows = useMemo(
    () => [{ avatar: summaryAvatar, localId }],
    [summaryAvatar, localId],
  );
  const avatarUrlByLocalId = useListedDocumentAvatarUrls(
    avatarRows,
    params.avatarBlobStore,
  );
  const photoCapability = getDocumentPhotoCapability(documentKind);
  const avatarUrl = photoCapability ? avatarUrlByLocalId[localId] : undefined;
  const storedIcon =
    documentSummary?.icon !== undefined
      ? documentSummary.icon
      : (documentInfo?.local.icon ?? null);
  const { beginRequest, commitIfCurrent, effectiveIcon } =
    useSavedIconOverrideState(localId, storedIcon);
  const selectedIcon = normalizeStoredIcon(effectiveIcon);
  const thumbnailUrl =
    !photoCapability && isThumbnailDocumentKind(documentKind) && !selectedIcon
      ? avatarUrlByLocalId[localId]
      : undefined;
  const isReadOnly =
    isContainerReadOnly?.(activeContainerId ?? containerId) ?? false;
  const canManageIcon =
    Boolean(setDocumentIcon) &&
    canWriteDocumentSummary(documentSummary) &&
    !isReadOnly;

  const handleSelectIcon = useCallback(
    async (icon: string | null): Promise<boolean> => {
      if (!setDocumentIcon) return false;
      const { baseStoredIcon, requestId } = beginRequest();
      const result = await setDocumentIcon({
        containerId: activeContainerId ?? containerId,
        documentId:
          documentSummary?.documentId ?? documentInfo?.local.documentId ?? null,
        documentKind,
        icon,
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
    defaultIcon: getDocumentTypeIcon(documentKind),
    effectiveIcon,
    handleSelectIcon,
    hasAvatar: Boolean(avatarUrl),
    selectedIcon,
    thumbnailUrl,
  };
}
