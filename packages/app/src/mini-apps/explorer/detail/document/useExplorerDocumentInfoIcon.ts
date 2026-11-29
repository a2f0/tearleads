import type {
  DocumentInfo,
  DocumentSummary,
  StoredDocumentKind,
} from "@tearleads/client-sdk";
import { useCallback, useEffect, useMemo, useState } from "react";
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

function useSavedIconOverride(localId: string, storedIcon: string | null) {
  const [savedIconOverride, setSavedIconOverride] = useState<{
    readonly icon: string | null;
    readonly localId: string;
  } | null>(null);

  useEffect(() => {
    void localId;
    setSavedIconOverride(null);
  }, [localId]);

  useEffect(() => {
    if (
      savedIconOverride &&
      savedIconOverride.localId === localId &&
      savedIconOverride.icon === storedIcon
    ) {
      setSavedIconOverride(null);
    }
  }, [localId, savedIconOverride, storedIcon]);

  const effectiveIcon =
    savedIconOverride && savedIconOverride.localId === localId
      ? savedIconOverride.icon
      : storedIcon;
  return { effectiveIcon, setSavedIconOverride };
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
  const { effectiveIcon, setSavedIconOverride } = useSavedIconOverride(
    localId,
    storedIcon,
  );
  const isReadOnly =
    isContainerReadOnly?.(activeContainerId ?? containerId) ?? false;
  const canManageIcon =
    Boolean(setDocumentIcon) &&
    canWriteDocumentSummary(documentSummary) &&
    !isReadOnly;

  const handleSelectIcon = useCallback(
    async (slug: string): Promise<boolean> => {
      if (!setDocumentIcon) return false;
      const updatedSummary = await setDocumentIcon({
        containerId: activeContainerId ?? containerId,
        documentId:
          documentSummary?.documentId ?? documentInfo?.local.documentId ?? null,
        documentKind,
        icon: toStoredDocumentIcon(documentKind, slug),
        localId,
      });
      if (!updatedSummary) return false;
      setSavedIconOverride({ icon: updatedSummary.icon ?? null, localId });
      return true;
    },
    [
      activeContainerId,
      containerId,
      documentInfo?.local.documentId,
      documentKind,
      documentSummary?.documentId,
      localId,
      setDocumentIcon,
      setSavedIconOverride,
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
