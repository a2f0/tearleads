# Document history

`documents.openHistory(localId)` resolves to a
[`DocumentHistory`](../../../packages/client-sdk/src/workflows/documents/history/documentHistoryTypes.ts):
a read-only replay of the document's durable local history, or `null` while the
database is not ready or the document has no history yet. Every device holds a
document's complete operation log, so this needs no network. Internal SDK code
bridges to the Rust engine via `openEngineDocumentHistory` in
[`engineDocumentHistory.ts`](../../../packages/client-sdk/src/engine-workflows/documents/engineDocumentHistory.ts)
backed by [`history.rs`](../../../packages/core/crates/tearleads-engine/src/editing/history.rs);
external hosts call `documents.openHistory`.

## Reading a replay

- `stops` lists every change, oldest first. Each
  [`DocumentHistoryStop`](../../../packages/client-sdk/src/workflows/documents/history/documentHistoryTypes.ts)
  names the Loro `peerId` and counter range that made it and `committedAt`, the
  Unix milliseconds the writing device recorded (`null` when it recorded none).
  Resolve a stop's writer by matching `peerId` and its counters against the
  local verified [edit-attribution](../../sync/document-rekey-and-audit-history.md#signed-write-headers)
  ledger (`document_verified_attribution`), served offline through the Rust
  `document-session` / `document-history` ViewModel slices. Each verified
  upload span also carries `serverCreatedAt`, when the server stored that
  upload: the span covering a stop's `startCounter` bounds `committedAt` from
  above, since a change cannot have been made after it was stored. Voided
  updates never enter the ledger, so any later valid upload carrying those
  operations supplies the writer and upload-time bound (see [edit
  attribution](../../sync/advisory-op-spans.md#edit-attribution)).
- `viewAt(index)` returns the document after `stops[0..index]` as a
  `DocumentHistoryView`: the content fields of a
  [`DocumentSnapshot`](../../../packages/client-sdk/src/stores/documents/types.ts)
  (`text`, `structuredFields`, `rows`, `attachments`, `documentKind`, `title`,
  `fieldValidationIssues`). `-1` is the empty document before the first change.
- `changeAt(index)` returns a
  [`DocumentHistoryChange`](../../../packages/client-sdk/src/workflows/documents/history/documentHistoryChange.ts):
  what that stop changed against the one before it. Text is reported as the
  single region that differs, in UTF-16 units; fields, row cells, and attachment
  slots are listed by key. `isEmptyDocumentHistoryChange` tells a step with no
  visible effect.
- `versionAt(index)` returns the `DocumentHistoryVersion` that heads the stop.
- `close()` releases the replay's WASM document. Always call it.

## Restoring a version

`DocumentStore.restoreContent(content, options?)` writes a past version's
`text`, `structuredFields`, and `rows` back into the live document. When
`content.attachments` is provided, it also recovers attachments best-effort:
replaced files before the content is written, missing ones once it has
persisted. Pass a
[`DocumentHistoryView`](../../../packages/client-sdk/src/workflows/documents/history/documentHistoryTypes.ts),
or any
[`DocumentRestoreContent`](../../../packages/client-sdk/src/data/documents/documentRestore.ts).
It resolves `true` when the document durably holds that restored content
(including when it already matched), and `false` when the content restore was
refused or did not persist; the returned boolean does not reflect attachment
recovery, whose results arrive via `options.onAttachmentsRestored` only when
attachments were missing.

- Nothing is rewound. The restore is one ordinary local write made of new
  operations, so it syncs, merges with concurrent edits, and appears in the
  history as its own stop. The version it replaced stays there to go back to.
- It passes the same admission as any other edit: the document must be ready
  and writable, and `options.stillCurrent` is checked at
  [queue execution](./public-api.md#host-controlled-mutation-admission).
- When `content.attachments` is present, missing or replaced attachments are
  recovered best-effort from verified local bytes or the API's 24-hour
  [retention grace period](../../sync/attachment-retention.md)
  (`GET /documents/:documentId/attachments/recoverable*`), guarded by
  `options.attachmentStillCurrent` and reported through
  `options.onAttachmentsRestored`
  ([`document_restore.rs`](../../../packages/core/crates/tearleads-engine/src/editing/document_restore.rs)).
  Attachments detached past the 24-hour grace period with no local bytes left
  cannot be recovered.
- A replaced file is fetched before the content is written. Its entry changes
  only if the file is then on this device and undamaged, and its upload is
  queued in the same step. Otherwise the document keeps the newer file.
- It is always its own stop, even in the same second as the edit before it:
  the restore closes the changes before it and commits under a message of its
  own, so the change merge interval never folds it into the version it
  replaced.
- Rows are restored so that concurrent restores merge safely. A row that still
  exists is patched cell by cell under its own id, a row the version did not
  have is removed, and a row the document no longer has comes back as a new
  row with a new id, at the end. Two devices restoring the same version at
  once each add their own copy rather than two rows sharing an id. Row order
  is not restored, because a row cannot be moved.
- The document kind is not changed.

## Copying a version

A copy needs no call of its own. Open a new document with a
`DocumentHistoryView` as its birth: `documents.open` (or a container's
`openDocument`) with a fresh `localId`, the view's `documentKind` as
`initialDocumentKind`, its `text` as `initialText`, its `structuredFields` as
`initialStructuredFields`, and each row's `fields` as `initialRows`. Leave
fields and rows out for a note: a store refuses to open one with fields, and
would write its rows without saying so.

- The new document shares nothing with the one it was copied from: no
  history, no identity, and no row ids. Its rows keep the version's order.
- Attachments are not carried over. A view lists the attachments a version
  referenced, not bytes this device still has.
- The host decides where a copy may go. The SDK applies document creation's
  own checks, not the host's folder rules.
- The host also decides which fields a copy carries. A field that names an
  attachment slot, or that a host uses to find one particular document, does
  not belong in a second document.

## What a replay is

The replay is a capture of what was durable when it was opened. It is loaded
into a scratch document, so the open document store keeps editing and syncing;
open another replay to see later edits.

Stops play by recorded time, then Lamport time, then peer, and a change never
plays before one it depends on. Every `viewAt` is therefore a version the
document really had, even when a clock was wrong. A writer's consecutive
commits share one stop only within the
[change merge interval](../../sync/document-rekey-and-audit-history.md#change-times).

Replaying a distant stop of a large document can take tens of milliseconds:
call `viewAt` outside rendering.

## Founding update

`documents.readFoundingUpdate(localId)` resolves to a
[`DocumentFoundingUpdate`](../../../packages/core/crates/tearleads-engine/src/editing/history_verify.rs):
the first update the server committed for a synced document, replayed alone. A
seeded create commits its update in the create transaction, so this is the
content the document was created with, and no later edit changes it.

- `content` is a `DocumentHistoryView` of that update alone.
- `seedTag` is the seed fingerprint the update wrote, if any.
- `writerUserId` is the signer of the update, verified like any pulled write
  header.

It needs the network: it pulls the first history page from a null version,
verifies it like any sync page, and replays only the first update in a scratch
document. It persists nothing and leaves open stores untouched. It resolves to
`null` while the database is not ready or the device is offline, and when the
document has no remote record or no updates.

The Continuity seed importer uses it before resuming uploads into a document an
earlier run created. The current fingerprint cannot show when it was written:
any writer can copy it into a later edit. The order is the server's commit
order, which this device trusts as it does for every sync page.

## Verifying history

`documents.verifyHistory(localId, options?)` checks the document's durable
local history against the signed updates the server retains. It resolves to a
`DocumentHistoryVerification`, or to `null` while the database is not ready.
The Rust engine implements raw history verification in
[`step_doc_verify.rs`](../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc_verify.rs)
and
[`history_verify.rs`](../../../packages/core/crates/tearleads-engine/src/editing/history_verify.rs);
external hosts call `documents.verifyHistory`.

It needs the network. It pulls the document's whole update history from a null
version, a page at a time. For every update it checks what a sync pass checks:
the ciphertext and metadata hashes the write header signed, the header's
signature, that its signer was authorized, and the content key's commitment. It
judges each page in server order, rebuilds the accepted updates in a scratch
document, and compares the rebuild with the local history.

| `status` | Meaning |
| --- | --- |
| `verified` | Every operation both histories hold is the same operation, with the same commit time, in both. |
| `mismatch` | Some operation both hold differs. `signed` is a `DocumentHistory` over the rebuild, to show in place of the local replay. The caller must `close()` it. |
| `unavailable` | No verdict was reached, for `reason`. |

The comparison covers the operations both histories hold. An edit this device
has not sent is outside it. So is an update the device has not pulled, which
`serverAhead` reports.

`verified` and `mismatch` also carry:

- `localVersion`: the version of the durable history that was compared, as
  `versionAt` reports one, with its entries in no set order. A replay ends at
  this version only if it was opened from the same durable history, so
  compare it with `versionAt(stops.length - 1)` before applying a result to
  an open replay.
- `ranges`: verified per-upload attribution ranges
  ([`credit_document_history_updates`](../../../packages/core/crates/tearleads-engine/src/editing/history_verify.rs)),
  in the shape of
  [edit-attribution](../../sync/advisory-op-spans.md#edit-attribution) ranges
  but built on this device from verified write headers and decrypted
  `PeerClaim` bindings. Each credits a run of one peer's counters to the first
  accepted update that carried it, with `authorityKind` set to `authored` when
  a verified `PeerClaim` matches the uploader, `relayed` when a verified
  `PeerClaim` names another authoring device or user (populating `author*`
  alongside `writer*`), or `direct` when no verified `PeerClaim` is present. An
  operation no range covers is not in the server's history: this device has not
  sent it, or the server no longer serves it. The result does not say which.
- `serverAhead`: the server's history holds operations the local one does
  not.
- `voidUpdateCount`: served updates left out of the rebuild as
  [void](../../glossary/content.md#void-update).

| `reason` | Cause |
| --- | --- |
| `offline` | The device is offline, or has no keys or signed-in author. |
| `not_synced` | The document has no remote record, or the server holds no update of it. |
| `epoch_key_unreachable` | An older content key cannot be reached from this device. The result carries `contentKeyEpoch` and the [`DocumentRawHistoryUnavailableError`](../../../packages/client-sdk/src/workflows/documents/syncPlan/documentRawHistoryError.ts). |
| `rejected` | A served page failed a signature or integrity check, or the server repeated a page cursor. |
| `unsettled` | This device could not finish reading: a Loro runtime failure, an update the judge held behind one, consecutive empty non-advancing pages, or a document already reading suspect updates one a page. |
| `too_large` | The server holds more than 20,000 updates of the document ([limits](../../limits-hard.md#loro-runtime)). |
| `interrupted` | `options.signal` aborted, the session's scope changed, or a request, or material a check needed, did not arrive. |

`options.signal` stops a verification between pages. `options.onProgress`
receives `updatesRead` and `updatesTotal` after each page. Every outcome
above is returned, never thrown; a failure that is none of them, such as a
database error, is thrown.

Verification reads beside the open document store, never through it. It
takes no sync lane and no write chain, so editing and sync go on while it
waits for the server. It records no void, attempt, cursor, or sync failure.
During pagination it writes
[read-window](../../glossary/sync.md#loro-read-window) rows — one a page, each
removed before the next page is requested — and on a full clean history walk it
atomically backfills local verified attribution spans in
`document_verified_attribution` and clears any pre-v36 baseline marker. As with
every window, while one is open no other window of the same process counts a
death. A process that dies while verifying leaves one such row: it counts toward
no update, and the document's next sync pass removes it.

A void this device recorded while importing is judged again against the full
history. A void the payload alone decides, and one this device's runtime failed
for good, stay void.

It is on-demand work, not a background check:

- It makes one request for every 64 updates or 48 MiB of history, up to the
  20,000-update cap (returning `too_large` above that bound, `rejected` on
  repeated cursors or signature failure, or `unsettled` on consecutive empty
  non-advancing pages).
- The judging, the rebuild, and the final comparison run on the main thread,
  a page at a time.
- Memory holds the local history, the rebuild, and one page, beside the live
  document and any open replay.
- The judge keeps its 32 MiB rebuild budget for each request. A void whose
  import changed the scratch document costs a rebuild of the history so far,
  so past that size the updates after such a void are put off. The same page is
  then requested again, and only what was put off is judged, with a new budget.
  Each request judges at least one more update.

## Trust limits

A replay shows this device's copy of the history. Until it is verified it is
unchecked against the server's retained signed updates.

`verified` means this device's copy is, operation for operation and commit
time for commit time, what a fresh reader builds from the signed updates the
server serves, each authenticated on this device. A device whose local history
diverges from the retained signed stream gets `mismatch`, as long as the server
serves those updates and the device can reach their keys.

It does not mean any of these:

- That the server served everything. A server can leave updates out. One
  this device holds then has no range, the same as an edit it has not sent;
  one it never held is not missed at all.
- That a time is true. Change times and `signedAt` are
  [self-reported](../../sync/document-rekey-and-audit-history.md#change-times) by
  the writing device, and `createdAt` is the server's own, unsigned. A stop's
  upload time bounds its time from above, for a change that has been
  uploaded; nothing bounds it from below.
- Who typed a change. A range names the member whose device signed the
  upload, and an upload can carry another member's operations.
- That each peer's operations came from its owner. Only the server enforces
  [peer ownership](../../sync/advisory-op-spans.md#peer-ownership).
- That another reader leaves out the same updates. A void is this reader's
  own judgement, under its Loro decoder.

Two limits are the history's own, verified or not:

- Attachment bytes that were later detached are retained on the server only for
  the 24-hour GC grace period ([attachment retention](../../sync/attachment-retention.md)):
  a history view lists the attachment a version referenced, and restore can
  recover it only while verified local bytes or the grace-period object still
  exist.
- Folder placement, sharing, and access changes are not part of a document's
  Loro history and are not replayed.
