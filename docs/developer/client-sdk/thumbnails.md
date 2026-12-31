# Attachment thumbnails

The SDK keeps a local cache of thumbnails for image and PDF attachments, so
lists, avatars, and tiles can show a small image without decoding the original.
Thumbnails are never synced: each device draws its own from the attachment
bytes it holds. The [storage layout](../../storage-layout.md#thumbnail-storage)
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
(`RenderedBlobThumbnails`), or, when it cannot draw the source, a
`BlobThumbnailRefusal` naming why (`mismatched-type`, `malformed`,
`too-many-pixels`, `undecodable`, `unreadable-pdf`, `password-pdf`, or
`no-pages`, with the decoder's error name where one refused it), or `null`
to refuse without a reason. A failed `source.read` must reject the render:
refusing instead would record a source that could not be read as
unrenderable, never tried again. The SDK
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
holds the per-device setting and binds to the active Rust engine thumbnail
backend
([`engineThumbnailBackfill.ts`](../../../packages/app/src/providers/engine/thumbnails/engineThumbnailBackfill.ts)).
The host persists the user's choice, passes it as `thumbnailsEnabled` (on by
default) when it creates the client, so nothing is drawn before it is applied,
and applies changes with `setEnabled(enabled)`. While it is on and a renderer
is present:

- Opening a database binds the engine backend and starts a backfill pass that
  draws every held image or PDF attachment needing thumbnails under the current
  `rendererVersion`. Attachment mutations, downloads, recoveries, restores, and
  seeds invalidate both `explorer` and `sync-queues` in the same invalidation
  batch, which clears skipped unheld keys and debounces a follow-up pass via
  `requestBackfill()`; the runner's own thumbnail writes (`explorer` +
  `document-session` without `sync-queues`) and empty sync status ticks
  (`runtime` + `sync-queues` + `system-monitor` without `explorer`) do not
  trigger extra scans.
- Sources over 64 MiB (`BLOB_THUMBNAIL_MAX_SOURCE_BYTES`) are refused from
  candidate metadata without reading their bytes across the engine bridge.
- Disposing the client stops any active pass, as `Tearleads.dispose()` ends
  that scope's other background work, while leaving the facade reusable for
  the next identity.

Turning the setting off stops drawing and aborts a running pass. Thumbnails
already drawn are kept and still read. A source the renderer refuses, or
whose type gets no thumbnail, is recorded as `unrenderable` under the current
`rendererVersion` and not tried again until the renderer version bumps or the
cache is cleared; transient failures (including `pdf.js`'s
`UnknownErrorException`) are recorded as `retryable` with a bounded retry
budget (three attempts with cooldown via `next_retry_at_ms`, waking on a timer)
before settling as `unrenderable`. Reclaiming an orphaned attachment, purging
a document's unreferenced blobs, or restoring a backup removes the affected
thumbnail files and `blob_thumbnails` rows
([`local_files.rs`](../../../packages/core/crates/tearleads-engine/src/sync/attachments/local_files.rs),
[`commands_doc_lifecycle.rs`](../../../packages/core/crates/tearleads-runtime/src/documents/commands_doc_lifecycle.rs),
[`pipeline.rs`](../../../packages/core/crates/tearleads-engine/src/backup/pipeline.rs)).

## Logs and profiling

Each draw the device attempts is measured: the source's type and size, how
long it took, and whether it was drawn, refused, or failed. Lines never name
the attachment or its storage key, and the type comes from a fixed list
([`reportedThumbnailSourceType`](../../../packages/client-sdk/src/data/blobs/blobThumbnails.ts)):
after `image/` a sharer writes what they like, so any type not on it reads
`image/other`. Draws are grouped in runs: a backfill pass, or the draws
queued by uploads and downloads until that queue empties or the open
database or setting changes.

- A drawn source logs its total time (from opening its source), its time to
  draw, its time to store (waiting for the source's lock included), and the
  size and type of its thumbnails:
  `Thumbnails: drew image/png (2.4 MB) in 210 ms: render 205 ms, store 5 ms;
  39 KB of image/webp.`
- A refused one logs why, with the decoder's error name where one refused it:
  `Thumbnails: did not draw image/heic (1.2 KB) after 40 ms: the image
  decoder rejected it (EncodingError).`
- A failed one logs, as an error, whether it stopped reading the source,
  drawing it, or storing it, and the name of what was thrown:
  `Thumbnails: could not draw application/pdf (3.1 MB) while drawing it,
  after 1.4 s; a later pass tries again: ThumbnailCanvasUnavailable`. Never
  its message: a decoder's or pdf.js's text can quote the file, and the blob
  store's or SQLite's can name a storage key. A name that is not a bare
  identifier, or a thrown value that is not an `Error`, reads `Error`. The
  app's renderer names its own failures (`ThumbnailCanvasUnavailable`,
  `ThumbnailCanvasNotEncoded`, `ThumbnailEncodingsDiffer`) so the name says
  which.
- A run of more than one draw ends with a summary: how many were drawn,
  refused, and failed, and each type's median and slowest time.

The System Monitor keeps the last thousand lines, so a run logs only its
first five drawn, first ten refused, and first ten failed sources one by one,
so refusals never hide a failure; the summary counts the rest. A cancelled
draw is not a draw and logs nothing. Each draw is also timed on the DevTools
Performance panel's **Thumbnails** track, which never leaves the device.

`subscribeDraws(listener)` announces every draw as a `ThumbnailDraw`, with
its `trigger` (`ThumbnailDrawTrigger`: `commit` or `backfill`), a refusal's
`reason` (`ThumbnailNotDrawnReason`), and a failure's `stage`
(`ThumbnailDrawStage`) and the `error` thrown, so a host can pass failures to
its own diagnostics; narrow it on `outcome`. The `error` is the raw thrown
value, whose text can name a storage key, so a host reduces it before it
leaves the device. A host's logger or listener that
throws loses that line, never the draw. A renderer's refusal is a
`BlobThumbnailRefusal` whose `refused` is a `BlobThumbnailRefusalReason`; an
unknown reason reads `unspecified`, and an error name that is not a bare
identifier is dropped. A drawn line names its thumbnails' type from the same
fixed list as sources, and a rendering that is not one image per size reads
`unusable`.

## Anonymous telemetry

While the user shares [anonymous telemetry](../operations/sentry.md#consent),
the app forwards each failed draw to its private error diagnostics
([`useThumbnailFailureDiagnostics`](../../../packages/app/src/providers/sdk/useThumbnailFailureDiagnostics.ts)).
[`thumbnailFailure.ts`](../../../packages/diagnostics/src/client/thumbnailFailure.ts)
reduces it to coarse tags, and the event boundary drops a thumbnail event any
of whose tags leaves this vocabulary:

| Field | Decision | Sent as |
| --- | --- | --- |
| trigger | send | `commit` or `backfill` |
| stage | send | `read`, `render`, or `store` |
| source type | send | the SDK's reported type (`other` when missing or not an image), else `image/other` |
| source size | coarsen | `lt-100kib`, `lt-1mib`, `lt-10mib`, `lt-64mib`, `gte-64mib`, `unknown` |
| elapsed time | coarsen | `lt-100ms`, `lt-1s`, `lt-3s`, `lt-10s`, `lt-30s`, `gte-30s` |
| error name | coarsen | a fixed list of runtime, DOM, pdf.js, and app renderer error names, else `other` |
| error message | coarsen | a label for a known phrasing from the app's renderer or pdf.js, else `other` |
| storage key, name, contents, message text | drop | never sent |

The event's message is fixed, `Thumbnail could not be drawn (<stage>)`, and
its exception type `ThumbnailError`. It keeps the thrown value's stack frames
that point into the app's own bundle, as other error reports do, and is sent
without them when there are none, as when pdf.js or the browser threw. The
first failure of each kind in a page load (its stage, whether the source is a
PDF, and the error's name and message label) becomes a `warning` event; later
ones send nothing, so a backfill that fails on every source sends one event.
The [client event budget](../operations/sentry.md#collection-policy) still
applies: should it drop a kind's first event, that kind sends nothing more
that page load.

Drawn and refused sources, and every timing beyond a failure's coarse elapsed
bucket, stay on the device. A refusal describes the user's file rather than a
fault, and the [collection policy](../operations/sentry.md#collection-policy)
sends errors only, never performance data.

## Reading and watching

| Member | What it does |
| --- | --- |
| `read(storageKey, size)` | Returns an `AttachmentThumbnail` (`bytes` and `mimeType`) or `null` |
| `clear()` | Stops any active pass, removes cached thumbnails and `blob_thumbnails` rows for the open database, notifies `subscribeChanges(null)`, and starts a fresh backfill pass when enabled |
| `subscribeChanges(listener)` | Calls the listener with a storage key whose thumbnails were drawn or deleted, or with `null` when a database opened, closed, or its cache cleared, so every earlier read is out of date |
| `subscribeDraws(listener)` | Calls the listener with each attempted draw (see [Logs and profiling](#logs-and-profiling)) |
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
type, or the renderer refuses it as `mismatched-type` without decoding
anything, so SVG, HTML, or a mislabelled file never reaches a decoder. The
decoder is given the format the bytes were sniffed as, never the declared
type.

- **Images** first have their size read from the header, without decoding.
  One that is malformed (`malformed`), or declares more than 64 megapixels
  (`MAX_THUMBNAIL_SOURCE_PIXELS`, about 256 MB as RGBA; `too-many-pixels`),
  is refused: a small file can claim an enormous image, and decoding it on
  every launch's backfill would exhaust the tab's memory. A GIF's first frame
  counts where it reaches past the declared screen. The rest decode with
  `createImageBitmap`, off the main thread.
- **PDFs** load pdf.js on first use, parse in its worker with XFA off, and draw
  the first page once at the largest edge. Embedded images over the same pixel
  limit are skipped (`maxImageSize`). pdf.js 6 runs no document scripts and
  compiles no fonts with `eval`. Unambiguously unreadable PDFs are refused
  immediately: `InvalidPDFException` as `unreadable-pdf`,
  `PasswordException` as `password-pdf`, and no first page
  (`Invalid page request.`) as `no-pages`. `UnknownErrorException` (which the
  worker uses for both transient faults and generic parse failures) and other
  runtime/worker/canvas errors throw so the engine's bounded retry budget
  retries them up to three times before settling as `unrenderable`.

Each size is encoded as WebP, or PNG where the browser cannot encode WebP.
Only data a decoder rejects as undecodable (`InvalidStateError`, or the
`EncodingError` and `NotSupportedError` some engines use) is refused, as
`undecodable` with that name, and recorded as unrenderable. A canvas the
browser will not give or encode, sizes it encodes differently, or another
decode failure is the browser's doing, usually a brief memory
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
| Explorer, Search, Favorites, and Document Info items (`image` and `pdf` docs) | `small` | A small raster image's own bytes, else the document kind's icon (SVG `image` documents always show the kind's icon) |
| Attachment tiles ([`useAttachmentTileUrl`](../../../packages/app/src/document-types/shared/useAttachmentTileUrl.ts)) | `large` | The image the document read for its preview, else an icon |
| Avatars ([`useAvatarUrls`](../../../packages/app/src/document-types/shared/avatar/useAvatarUrls.ts)) | `small` | A small image's own bytes, else the kind's glyph |

A PDF, or an image too large to preview automatically, shows a picture only
through its thumbnail. Full-size previews and zoom still read the original.

## Clearing the cache

Settings > General provides a **Clear thumbnail cache** action beside
**Generate thumbnails** (`tearleads.thumbnails.clear()`), backed by
`EngineThumbnailService/ClearBlobThumbnails` (`clearBlobThumbnails`). Clearing
removes every tracked thumbnail blob (`@small` and `@large`), empties the
device-local `blob_thumbnails` table, resets mounted displays, and starts a
fresh backfill pass when generation is enabled; committing a backup restore
also clears prior thumbnails. Nothing else refers to them, so clearing the
cache loses no data. Backups skip both.
