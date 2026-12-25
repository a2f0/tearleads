# Document avatars

Every document kind that keeps a photo gallery can choose one of its photos as
its avatar. Contacts, appliances, and tools all work this way through the same
modules, so a new kind gets avatars by declaring a gallery, not by writing its
own avatar code.

## Adding avatars to a kind

1. Give the kind's definition a `photos` capability
   ([`DocumentPhotoCapability`](../documentPhotos.ts)): the gallery's slot ID
   and the `avatarFallbackIcon` drawn in the circle before a photo is chosen.
   Also register avatar-slot passthrough for the kind in the Rust projector
   (`passthrough_avatar_photo_slot` in `tearleads-client/src/projectors/`,
   reached through
   [`projectDocumentWithRust`](../../../../../app-domain/src/utils/rustDocumentProjector.ts))
   so the projection preserves `avatarPhotoSlotId` (adding `photos` in
   TypeScript alone does not enable passthrough). Then add the gallery's slot
   ID to `avatar_gallery_slot` in
   [`avatar.rs`](../../../../../core/crates/tearleads-client/src/projectors/avatar.rs),
   so each projection records which attachment lists show as the avatar.
   Equipment kinds get their capability from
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

Each time a document is projected, locally or as it syncs in, the Rust
projector resolves the attachment a list shows: the chosen photo's current
square crop, else the photo. The SDK stores it in
`document_avatar_projection`. Explorer's item rows, search rows, contact
summaries, and document summaries carry it as `avatar` (its storage key, MIME
type, and size) once its bytes are on this device. Explorer lists, Search, and
the document info header subscribe to engine document/attachment changes so
newly hydrated avatar bytes appear live without reopening each document.

## Cost

Each listed row reads its avatar with one lookup through two primary keys,
in the same query that lists it, and no document is opened. The avatar's
small thumbnail, or its image when no thumbnail is drawn, then loads as in
`useAvatarUrls`. A document projected before the table existed has no row
until it is next saved or synced, and shows the kind's glyph until then;
there is no backfill.
