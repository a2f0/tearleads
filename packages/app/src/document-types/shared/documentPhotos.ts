import type { DocumentPhotoSlotCapability } from "@tearleads/app-domain/document-types/shared/documentPhotos";
import type { IconGlyph } from "../../components/icons/iconGlyph";

/**
 * A document kind's photo gallery. Every kind with one can pick a gallery
 * photo as its avatar; `avatarFallbackIcon` stands in while none is chosen, in
 * the document's avatar control and wherever the document is listed.
 */
export interface DocumentPhotoCapability extends DocumentPhotoSlotCapability {
  readonly avatarFallbackIcon: IconGlyph;
}
