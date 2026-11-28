import type { ContainerItemRow } from "@tearleads/client-sdk";
import { useMemo } from "react";
import type { DocumentAvatarSource } from "../../../document-types/shared/avatar/documentAvatarSource";
import type { AvatarUrlById } from "../../../document-types/shared/avatar/useAvatarUrls";
import {
  type DocumentAvatarCandidate,
  useDocumentRowAvatarUrls,
} from "../../shared/explorer-items/documentAvatar";

/** Avatar URLs for the loaded window of the item list, keyed by local id. */
export function useExplorerItemAvatarUrls(
  source: DocumentAvatarSource | null,
  rows: ReadonlyArray<ContainerItemRow>,
): AvatarUrlById {
  const documents = useMemo(
    (): ReadonlyArray<DocumentAvatarCandidate> =>
      rows.flatMap((row) =>
        row.itemKind === "document"
          ? [{ documentKind: row.documentKind, localId: row.localId }]
          : [],
      ),
    [rows],
  );
  return useDocumentRowAvatarUrls(source, documents);
}
