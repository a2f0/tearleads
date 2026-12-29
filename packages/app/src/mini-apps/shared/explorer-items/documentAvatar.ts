import { IMAGE_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/image/imageDocumentDefinition";
import { PDF_DOCUMENT_KIND } from "@tearleads/app-domain/document-types/pdf/pdfDocumentDefinition";
import type { StoredDocumentKind } from "@tearleads/client-sdk";
import type { IconGlyph } from "../../../components/icons/iconGlyph";
import { getDocumentPhotoCapability } from "../../../document-types/registry";
import type { AvatarUrlById } from "../../../document-types/shared/avatar/useAvatarUrls";

export interface DocumentAvatarVisual {
  fallbackIcon: IconGlyph;
  imageUrl: string | undefined;
}

interface DocumentAvatarCandidate {
  readonly documentKind: StoredDocumentKind;
  readonly localId: string;
}

export function isThumbnailDocumentKind(kind: StoredDocumentKind): boolean {
  return kind === IMAGE_DOCUMENT_KIND || kind === PDF_DOCUMENT_KIND;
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

export function getDocumentThumbnailUrl(
  row: DocumentAvatarCandidate,
  avatarUrlByLocalId: AvatarUrlById,
): string | undefined {
  return isThumbnailDocumentKind(row.documentKind)
    ? avatarUrlByLocalId[row.localId]
    : undefined;
}
