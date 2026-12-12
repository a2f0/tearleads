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
- [`documentAvatarSource.ts`](documentAvatarSource.ts) opens a listed
  document to read its avatar. It opens only a document with a local copy, and
  with `createIfMissing: false`, so a stale row is never created, even when
  the document is deleted while it opens. It uses the document's own
  container, not the listing's, and opens on demand, so opening starts no
  remote sync. A view that later opens the document normally still gets its
  startup probe. The source
  keeps each store it loaded, so a list that scrolls back or remounts reads it
  without reopening, and drops one a relink displaced.
- [`useDocumentAvatarUrls.ts`](useDocumentAvatarUrls.ts) follows those stores
  and maps each chosen avatar to an object URL. Explorer uses it for the loaded
  window of its item list. When a relink displaces a followed store, it opens
  the document again and follows the record that now owns it.
- [`DocumentAvatarImage.tsx`](DocumentAvatarImage.tsx) draws the circle on
  every surface: the document, the Contacts list, and Explorer rows and tiles.

## The projected avatar

Each time a document is projected, locally or as it syncs in, the Rust
projector resolves the attachment a list shows: the chosen photo's current
square crop, else the photo. The SDK stores it in
`document_avatar_projection`, and Explorer's item rows carry it as
`avatar` (its storage key, MIME type, and size) once its bytes are on this
device. Rows read it with one indexed lookup, without opening the document.
A document projected before the table existed has no row until it is next
saved or synced; there is no backfill. No list draws `avatar` yet, so the
cost below still applies until Explorer reads it.

## Cost

Each listed document with a gallery opens a full store, as the Contacts list
does for every contact. The SDK keeps a store for the session, so scrolling a
large container grows memory until the database closes. Once open, a store
takes part in domain-wide sync requests like any open document. Reopening a
store replaces its runtime, which arms a reconnect probe when the connection
changed since it last saw one, so the avatar source opens each document once. A
document deleted while its avatar opens shows the kind's glyph, and the source
keeps no store for it, so a later listing tries it again.
