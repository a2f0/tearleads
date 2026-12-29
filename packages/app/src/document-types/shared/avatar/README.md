# Document avatars

Every document kind that keeps a photo gallery can choose one of its photos as
its avatar. Contacts, appliances, and tools all work this way through the same
modules, so a new kind gets avatars by declaring a gallery, not by writing its
own avatar code.

## Adding avatars to a kind

1. Add the kind and its gallery slot ID to the shared registry
   [`avatar-gallery-slots.json`](../../../../../core/crates/tearleads-client/avatar-gallery-slots.json),
   then regenerate
   [`avatarGallerySlots.ts`](../../../../../core/src/avatarGallerySlots.ts):

   ```sh
   UPDATE_AVATAR_GALLERY_SLOTS=1 bun test packages/core/src/avatarGallerySlots.test.ts
   ```

   `tearleads-client`'s `build.rs` compiles `avatar_gallery_slot` directly from
   that JSON so Rust preserves `avatarPhotoSlotId` during projection (reached
   through
   [`readProjectedFieldsWithRust`](../../../../../app-domain/src/utils/rustDocumentProjector.ts))
   and records which attachment lists show as the avatar. Give the kind's
   definition a `photos` capability
   ([`DocumentPhotoCapability`](../documentPhotos.ts)) reading its slot ID from
   `AVATAR_GALLERY_SLOT_BY_KIND` in `@tearleads/core`, plus the
   `avatarFallbackIcon` drawn in the circle before a photo is chosen. Equipment
   kinds get their capability from
   [`createEquipmentDocumentType`](../../../../../app-domain/src/document-types/shared/equipmentDocumentDefinition.ts).
2. Render [`DocumentAvatar`](DocumentAvatar.tsx) in the document's `leading`
   slot. It offers the gallery's photos, the camera, an upload with a circular
   crop, and removal.

Explorer then shows the avatar in place of the kind's glyph. It finds kinds
with galleries through `getDocumentPhotoCapability` in the
[registry](../../registry.ts).

## Modules

- [`documentPhotos.ts`](../documentPhotos.ts) stores the selection as the
  `avatarPhotoSlotId` field. It names a gallery photo, which may have a cached
  square crop.
- [`documentAvatarRef.ts`](documentAvatarRef.ts) resolves the selection to the
  blob a list row loads.
- [`useAvatarUrls.ts`](useAvatarUrls.ts) turns refs into object URLs and
  revokes them when they change. Each URL is the avatar's small cached
  [thumbnail](../../../../../../docs/developer/client-sdk/thumbnails.md) when
  this device drew one, else the image itself when it is small enough to
  preview. A thumbnail drawn later replaces the shown image without a gap,
  through the `thumbnailChanged` event of
  [`avatarUrlLoadMachine.ts`](avatarUrlLoadMachine.ts).
- [`useListedDocumentAvatarUrls.ts`](useListedDocumentAvatarUrls.ts) maps
  listed rows to avatar URLs from the avatar each row carries (below), so no
  listed document is opened. Explorer's item list and folder search, the
  Search mini-app, Favorites, and the document info header use it.
- [`DocumentAvatarImage.tsx`](DocumentAvatarImage.tsx) draws the circle on
  every surface: the document, the Contacts list, and Explorer rows and tiles.

## The projected avatar

Each time a photo-gallery document is projected, locally or as it syncs in, the
Rust projector resolves the attachment a list shows: the chosen photo's current
square crop, else the photo. The SDK stores it in `document_avatar_projection`.
File-backed `image` and `pdf` documents have no gallery projection; instead,
the summary and digest queries resolve their latest attached, non-detached
raster image (excluding `image/svg+xml`) or `application/pdf` attachment from
`document_attachment_blob_projection`. Explorer's item rows, search rows,
contact summaries, and document summaries carry whichever attachment applies as
`avatar` (its storage key, MIME type, and size) once its bytes are on this
device. Explorer lists, Search, and the document info header subscribe to
engine document/attachment changes so newly hydrated bytes appear live without
reopening each document.

## Cost

Each listed gallery row reads its avatar with one lookup through two primary
keys in the same query that lists it; `image` and `pdf` rows resolve their
latest thumbnail-capable slot with a correlated primary-key subquery on
`document_attachment_blob_projection` in that same statement, so no document is
opened and existing `image` and `pdf` rows need no re-projection. The small
thumbnail, or a small image's own bytes when no thumbnail is drawn, then loads
as in `useAvatarUrls`. A photo-gallery document projected before
`document_avatar_projection` existed has no row until it is next saved or
synced, and shows the kind's glyph until then; there is no backfill.
