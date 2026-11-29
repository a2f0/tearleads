import type { StoredDocumentKind } from "@tearleads/client-sdk";
import { useMemo } from "react";
import type { IconGlyph } from "../../../components/icons/iconGlyph";
import { getDocumentPhotoCapability } from "../../../document-types/registry";
import type {
  AvatarDocument,
  DocumentAvatarSource,
} from "../../../document-types/shared/avatar/documentAvatarSource";
import type { AvatarUrlById } from "../../../document-types/shared/avatar/useAvatarUrls";
import { useDocumentAvatarUrls } from "../../../document-types/shared/avatar/useDocumentAvatarUrls";

export interface DocumentAvatarVisual {
  fallbackIcon: IconGlyph;
  imageUrl: string | undefined;
}

export interface DocumentAvatarCandidate {
  readonly documentKind: StoredDocumentKind;
  readonly localId: string;
}

export function getDocumentAvatar(
  row: DocumentAvatarCandidate,
  avatarUrlByLocalId: AvatarUrlById,
): DocumentAvatarVisual | null {
  const photos = getDocumentPhotoCapability(row.documentKind);
  return photos
    ? {
        fallbackIcon: photos.avatarFallbackIcon,
        imageUrl: avatarUrlByLocalId[row.localId],
      }
    : null;
}

function collectAvatarDocuments(
  rows: ReadonlyArray<DocumentAvatarCandidate>,
): ReadonlyArray<AvatarDocument> {
  const documentsByLocalId = new Map<string, AvatarDocument>();
  for (const row of rows) {
    const photos = getDocumentPhotoCapability(row.documentKind);
    if (photos && !documentsByLocalId.has(row.localId)) {
      documentsByLocalId.set(row.localId, {
        documentKind: row.documentKind,
        localId: row.localId,
        photos,
      });
    }
  }

  return [...documentsByLocalId.values()];
}

/** Avatar URLs for a loaded list of document rows, keyed by local id. */
export function useDocumentRowAvatarUrls(
  source: DocumentAvatarSource | null,
  rows: ReadonlyArray<DocumentAvatarCandidate>,
): AvatarUrlById {
  const documents = useMemo(() => collectAvatarDocuments(rows), [rows]);
  return useDocumentAvatarUrls(source, documents);
}
