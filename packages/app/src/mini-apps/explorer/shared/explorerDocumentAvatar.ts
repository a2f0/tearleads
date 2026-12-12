import type { ContainerItemRow } from "@tearleads/client-sdk";
import { useMemo } from "react";
import type { AvatarUrlById } from "../../../document-types/shared/avatar/useAvatarUrls";
import { useListedDocumentAvatarUrls } from "../../../document-types/shared/avatar/useListedDocumentAvatarUrls";

/** Avatar URLs for the loaded window of the item list, keyed by local id. */
export function useExplorerItemAvatarUrls(
  rows: ReadonlyArray<ContainerItemRow>,
): AvatarUrlById {
  const documents = useMemo(
    () => rows.flatMap((row) => (row.itemKind === "document" ? [row] : [])),
    [rows],
  );
  return useListedDocumentAvatarUrls(documents);
}
