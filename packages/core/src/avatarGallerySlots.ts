// @generated from packages/core/crates/tearleads-client/avatar-gallery-slots.json
// Update with: UPDATE_AVATAR_GALLERY_SLOTS=1 bun test packages/core/src/avatarGallerySlots.test.ts

/** Document kinds that own a photo gallery whose chosen photo renders as an avatar. */
export type AvatarGalleryDocumentKind =
  "appliance" | "contact" | "tool" | "vehicle";

/**
 * Single source of truth mapping each photo-gallery document kind to its
 * attachment slot prefix, synced with Rust's `avatar_gallery_slot` via
 * `packages/core/crates/tearleads-client/avatar-gallery-slots.json`.
 */
export const AVATAR_GALLERY_SLOT_BY_KIND: Readonly<
  Record<AvatarGalleryDocumentKind, string>
> = Object.freeze({
  appliance: "equipment-photos",
  contact: "contact-photos",
  tool: "equipment-photos",
  vehicle: "vehicle-photos",
});
