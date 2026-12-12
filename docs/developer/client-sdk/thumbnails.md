# Attachment thumbnails

The SDK keeps a local cache of thumbnails for image and PDF attachments, so
lists, avatars, and tiles can show a small image without decoding the original.
Thumbnails are never synced: each device draws its own from the attachment
bytes it holds. The [storage layout](../../storage-layout.md#the-thumbnail-namespace)
describes where they live on disk.

## The renderer

A host that can draw passes a
[`BlobThumbnailRenderer`](../../../packages/client-sdk/src/data/blobs/blobThumbnails.ts)
as `TearleadsOptions.thumbnailRenderer`. Its `render(request)` receives:

- `mimeType`: the attachment's type.
- `source`: a `BlobByteSource` of the attachment's plaintext.
- `edges`: the squares to fit, from `BLOB_THUMBNAIL_EDGES`: 192 pixels for
  `small` and 640 pixels for `large`.

It returns one encoded image per edge, with their shared `mimeType`
(`RenderedBlobThumbnails`), or `null` when it cannot draw the source. The SDK
asks it to draw only the types `isBlobThumbnailSourceType` accepts, `image/*`
other than SVG and `application/pdf`, and only sources up to 64 MiB. An SVG is
a document that can carry scripts, not pixels, so it gets none. The sharer
chooses the type, so the SDK compares it without case, parameters, or
surrounding space, and hands the renderer that normalized type. A host without
a renderer, such as the CLI, draws nothing.

The SDK hands the renderer attachments other people shared, before anyone
opens them, so treat every source as untrusted. Draw off the main thread where
the platform allows, and turn active content off: for PDFs, no script
evaluation. Each request carries an optional `signal`, aborted once the drawing
is no longer wanted (the setting turned off, the database changed, or the
client disposed); a renderer may stop then, and the SDK discards its result.

A host that passes its own `blobStore` keeps thumbnails in that store under
their own keys, so they last as long as the attachments beside them.

## When thumbnails are drawn

`tearleads.thumbnails`
([`Thumbnails`](../../../packages/client-sdk/src/client/blobs/thumbnails.ts))
holds the per-device setting. The host persists the user's choice, passes it
as `thumbnailsEnabled` (on by default) when it creates the client, so nothing
is drawn before it is applied, and applies changes with `setEnabled(enabled)`.
While it is on and a renderer is present:

- Committing an upload or a download queues its thumbnails. Queued draws run
  one at a time in the background, beside any backfill pass rather than after
  it, and read each source back from the blob store. The upload or sync does
  not wait for them. Draws still queued when the setting or the open database
  changes, or the client is disposed, write nothing.
- A backfill pass draws every held attachment that has no thumbnail record.
  It runs when a database opens or the setting is turned on.
  `requestBackfill()` starts a pass, or one more after the pass under way.
- A thumbnail whose file has gone, such as after its namespace was cleared,
  loses its record when read, so the next pass draws it again.

Turning the setting off stops drawing and aborts a running pass. Thumbnails
already drawn are kept and still read. A source the renderer cannot draw, or
whose type gets no thumbnail, is recorded as unrenderable and not tried again;
a renderer that throws leaves no record, so the next pass tries again.
Reclaiming an orphaned attachment deletes its thumbnails with it.

## Reading and watching

| Member | What it does |
| --- | --- |
| `read(storageKey, size)` | Returns an `AttachmentThumbnail` (`bytes` and `mimeType`) or `null` |
| `subscribeChanges(listener)` | Calls the listener with a storage key whose thumbnails were drawn or deleted |
| `backfill` | A `ThumbnailBackfillPhase`: `off`, `waiting` for a database, `running` with `done` and `total`, or `idle` |
| `enabled` | The current setting |
| `subscribe(listener)` | Calls the listener when the setting or the backfill phase changes |

The backfill's lifecycle is one explicit state machine,
[`thumbnailBackfillMachine.ts`](../../../packages/client-sdk/src/client/blobs/thumbnailBackfillMachine.ts).

## Clearing the cache

Thumbnails live in their own blob namespace,
`blobThumbnailNamespace(fingerprint)`, and the device-local `blob_thumbnails`
table. Nothing else refers to them, so deleting the namespace and the table's
rows loses no data, and the next backfill draws them again. Backups skip both.
