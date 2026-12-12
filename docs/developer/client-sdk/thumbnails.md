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
- Disposing the client stops queued draws and any pass, as
  `Tearleads.dispose()` ends that scope's other background work, but keeps
  the open database. The app disposes the client at every identity change, so
  the next identity's database starts a pass as it opens, and should the
  change fail, a requested pass still runs.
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
| `subscribeChanges(listener)` | Calls the listener with a storage key whose thumbnails were drawn or deleted, or with `null` when a database opened or closed, so every earlier read is out of date |
| `backfill` | A `ThumbnailBackfillPhase`: `off`, `waiting` for a database, `running` with `done` and `total`, or `idle` |
| `enabled` | The current setting |
| `subscribe(listener)` | Calls the listener when the setting or the backfill phase changes |

The backfill's lifecycle is one explicit state machine,
[`thumbnailBackfillMachine.ts`](../../../packages/client-sdk/src/client/blobs/thumbnailBackfillMachine.ts).

## In the app

The app passes
[`createAppThumbnailRenderer()`](../../../packages/app/src/providers/sdk/thumbnails/appThumbnailRenderer.ts),
which first reads a source's leading bytes. A raster image signature (PNG,
JPEG, GIF, WebP, BMP, or AVIF) or a PDF header must agree with the declared
type, or the renderer returns `null` without decoding anything, so SVG, HTML,
or a mislabelled file never reaches a decoder. The decoder is given the format
the bytes were sniffed as, never the declared type.

- **Images** first have their size read from the header, without decoding.
  One that is malformed, or declares more than 64 megapixels
  (`MAX_THUMBNAIL_SOURCE_PIXELS`, about 256 MB as RGBA), gets `null`: a
  small file can claim an enormous image, and decoding it on every launch's
  backfill would exhaust the tab's memory. A GIF's first frame counts where
  it reaches past the declared screen. The rest decode with
  `createImageBitmap`, off the main thread.
- **PDFs** load pdf.js on first use, parse in its worker with XFA off, and draw
  the first page once at the largest edge. Embedded images over the same pixel
  limit are skipped (`maxImageSize`). pdf.js 6 runs no document scripts and
  compiles no fonts with `eval`. A file pdf.js cannot read gets `null`:
  `InvalidPDFException`, `PasswordException`, `UnknownErrorException`
  (the worker's wrapper for any other parse failure, such as a broken page
  tree), or no first page (`Invalid page request.`). Any other failure, such
  as a worker that failed to load or a canvas the browser would not give
  while drawing, throws, so the next pass tries again.

Each size is encoded as WebP, or PNG where the browser cannot encode WebP.
Only data a decoder rejects as undecodable (`InvalidStateError`, or the
`EncodingError` and `NotSupportedError` some engines use) is recorded as
unrenderable. A
canvas the browser will not give or encode, sizes it encodes differently, or
another decode failure is the browser's doing, usually a brief memory
shortage, so it throws and a later pass tries again.
Where `createImageBitmap` is missing, the app passes no renderer.

The device's choice is the **Generate thumbnails** switch in Settings >
General, saved in `localStorage["tearleads.thumbnails"]` and on until turned
off. Other tabs of the same origin follow a change through `storage` events.
While a backfill runs, the switch shows its progress.

Displays read a thumbnail with
[`useCachedThumbnailUrl`](../../../packages/app/src/providers/sdk/thumbnails/useCachedThumbnailUrl.ts),
which reads again when `subscribeChanges` names the source or reports a
database change (`null`). Without one, a display shows what it did before:

| Display | Size | Without a thumbnail |
| --- | --- | --- |
| Blob list rows | `small` | A small image's own bytes, else a file-type icon |
| Attachment tiles ([`useAttachmentTileUrl`](../../../packages/app/src/document-types/shared/useAttachmentTileUrl.ts)) | `large` | The image the document read for its preview, else an icon |
| Avatars ([`useAvatarUrls`](../../../packages/app/src/document-types/shared/avatar/useAvatarUrls.ts)) | `small` | A small image's own bytes, else the kind's glyph |

A PDF, or an image too large to preview automatically, shows a picture only
through its thumbnail. Full-size previews and zoom still read the original.

## Clearing the cache

Thumbnails live in their own blob namespace,
`blobThumbnailNamespace(fingerprint)`, and the device-local `blob_thumbnails`
table. Nothing else refers to them, so deleting the namespace and the table's
rows loses no data, and the next backfill draws them again. Backups skip both.
