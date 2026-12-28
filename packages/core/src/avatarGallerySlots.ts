import avatarGallerySlotsJson from "../crates/tearleads-client/avatar-gallery-slots.json";

/** Document kinds that own a photo gallery whose chosen photo renders as an avatar. */
export type AvatarGalleryDocumentKind = keyof typeof avatarGallerySlotsJson;

/**
 * Single source of truth mapping each photo-gallery document kind to its
 * attachment slot prefix, shared with Rust's `avatar_gallery_slot` via
 * `packages/core/crates/tearleads-client/avatar-gallery-slots.json`.
 */
export const AVATAR_GALLERY_SLOT_BY_KIND: Readonly<
  Record<AvatarGalleryDocumentKind, string>
> = Object.freeze({ ...avatarGallerySlotsJson });
