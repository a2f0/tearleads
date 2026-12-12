import type { StoredDocumentKind } from "@tearleads/client-sdk";
import type { IconGlyph } from "../../../components/icons/iconGlyph";
import { getDocumentPhotoCapability } from "../../../document-types/registry";
import type { AvatarUrlById } from "../../../document-types/shared/avatar/useAvatarUrls";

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
