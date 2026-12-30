# Backup and restore

A local backup captures the active identity's SQLite database and the
attachment bytes available on that device. Use it to return to a snapshot or
take local data to another device. Keep your identity recovery phrase
separately. The backup password opens the file. Your recovery phrase restores
the identity you use to sign in.

## Export a backup

1. Unlock the identity you want to back up and open **Backup / Restore**.
2. On the **Backup** tab, enter and confirm a backup password. If you select
   **Back up without a password**, anyone holding the file can read or change
   its contents.
3. Select **Export Backup** and save the `.tbu` file. Check **Missing files**
   in the summary. A nonzero count means some referenced attachments had no
   local bytes to include.

The exporter reads the database tables, indexes, pending attachment references,
and downloaded attachment references in one transaction. After committing the
snapshot, it streams each distinct referenced storage key once from the local
blob store in 5 MiB parts. A file that exists only on the server contributes no
bytes to the backup. Keys that belong to one device alone are left out, and a
restore leaves the destination device's own in place.
[Export pipeline](../packages/core/crates/tearleads-engine/src/backup/pipeline.rs)

## Inside the file

Both export options produce the binary `.tbu` container (format version 19).
Pre-v19 backups (including `.tlbackup.json`) are strictly refused without
legacy conversion.

### File header (56 bytes, plaintext)

| Offset | Size | Field | Description |
| --- | --- | --- | --- |
| 0 | 12 | Magic | ASCII `TEARLEADSBAK` |
| 12 | 2 | Version | Format version (`19`), unsigned big-endian |
| 14 | 2 | Flags | Bit `0x0001` = encrypted; all other bits must be zero |
| 16 | 4 | KDF iterations | PBKDF2-SHA-256 iterations (`600000` by default; `0` when unencrypted) |
| 20 | 16 | Salt | Random PBKDF2 salt (all zero when unencrypted) |
| 36 | 12 | Base IV | Random AES-256-GCM base IV (all zero when unencrypted) |
| 48 | 8 | Reserved | Must be all zero |

### Chunks

Each chunk starts with a 12-byte big-endian header (`payloadLength` u32,
`chunkType` u8, `chunkFlags` u8 where bit `0x01` marks gzip compression,
2 reserved zero bytes, and sequential `chunkIndex` u32) followed by
`payloadLength` bytes.

| Chunk type | Compressed | What it contains |
| --- | --- | --- |
| `0` (`MANIFEST`) | gzip | Format marker `tearleads.local-backup.manifest`, version `19`, UTC `createdAt`, `missingBlobStorageKeys`, `source` (`databaseId`, `signingFingerprint`, `userAgent`), and `summary` counts. Always chunk `0`, allowing fast password and summary inspection. |
| `1` (`SCHEMA`) | gzip | Table DDL, column lists, and index DDL (`CREATE TABLE` / `CREATE INDEX`). |
| `2` (`TABLE_ROWS`) | gzip | One bounded batch (~4 MiB uncompressed) of rows for a single table. |
| `3` (`BLOB_PART`) | raw | Length-prefixed JSON part header (`storageKey`, `byteLength`, `partByteLength`, `partIndex`, `totalParts`) followed by up to 5 MiB of raw attachment bytes. |
| `4` (`END`) | gzip | Final chunk at exact EOF committing total `chunkCount`, `tableCount`, `rowCount`, `blobCount`, `blobBytes`, and `missingBlobCount`. |

For a password-protected export, the exporter derives a 256-bit AES-GCM key
from the UTF-8 password with PBKDF2-HMAC-SHA-256 (`600,000` iterations, 16-byte
salt; decoders accept `1,000` to `2,000,000` iterations). Each chunk's 12-byte
IV is `baseIv` with its last four bytes XORed with `chunkIndex`, and its
AES-256-GCM additional authenticated data (AAD) is the concatenation of the
56-byte file header and the 12-byte chunk header. This binds the plaintext
header, chunk order, chunk type, compression flag, and final `END` commitment
against tampering, reordering, or truncation. Decompression and encoding enforce
a 32 MiB per-chunk ceiling, which also bounds the serialized JSON size of any
single SQLite table row. The file name includes the export time and, when
available, the first 12 characters of the signing fingerprint, even for an
encrypted export.

The pure-Rust `tearleads-engine` pipeline encodes and verifies `.tbu` v19
archives
([`backup/codec.rs`](../packages/core/crates/tearleads-engine/src/backup/codec.rs),
[`backup/decoder.rs`](../packages/core/crates/tearleads-engine/src/backup/decoder.rs),
[`backup/pipeline.rs`](../packages/core/crates/tearleads-engine/src/backup/pipeline.rs))
across the standalone native Rust `tearleads-cli`, native desktop/mobile hosts,
and `tearleads-engine-wasm`
([`commands_backup.rs`](../packages/core/crates/tearleads-runtime/src/backup/commands_backup.rs)),
sharing the header and chunk IV/AAD framing in
[`backup/header.rs`](../packages/core/crates/tearleads-client/src/backup/header.rs).

![The backup password derives a 256-bit key with PBKDF2. The key encrypts each chunk with per-chunk AES-256-GCM, and the outer header records the salt and base IV beside it.](diagrams/backup-file.svg)

## Restore a backup

Restore replaces the active identity's local database. Export a backup first if
you want to keep the current local rows or pending edits. On a new device,
recover the original identity first if you also need its signing keys and access
to synced data.

Only restore backups that you made yourself, and give them a password. A backup
also holds work that was waiting when it was made: new folders and notes, edits
and attachments. After the next sign-in, the app signs that work with your keys
and sends it, and does not ask you before. So a changed file could make you the
author of what somebody else wrote. The waiting work does not move or share what
you had before: see [what waits in the file](#what-waits-in-the-file). A password
proves only that the writer of the file knew it. A file without one can be changed
by anybody who gets hold of it.

1. Open **Backup / Restore**, select **Restore**, then **Choose Backup File**.
2. For an encrypted file, enter its backup password and select **Restore
   Backup**. For a trusted passwordless file, select **Restore Unencrypted
   Backup**.
3. When the app reports success, select **Reload App** to reopen the restored
   database and rebuild the local views.
4. Sign in, if the app asks for it. An honest backup carries the user's
   ML-DSA-87-signed root creation statement (`personal_root_proofs`), so a new
   device that has unlocked the same identity verifies the personal root offline
   and opens Explorer directly on the restored folders before its first sign-in.
   If the backup lacks a verifiable personal-root proof (for example, an older
   file or a personal organization this device has already replaced), Explorer
   opens on a new, empty folder until sign-in, and the app says so after the
   restore. A device that has already recorded a replacement keeps that fence
   (`superseded_container_bindings`) when restoring an older backup; a
   brand-new device restoring a pre-replacement backup cannot know about the
   replacement until its first sign-in.

Selecting a file reads only its 56-byte header to check format, version, and
whether a password is required. During restore, the SDK authenticates every
chunk through the final `END` chunk, validates the schema and security anchors,
and checks for purge-pin conflicts before writing any attachment bytes or
touching SQLite. A wrong password, truncated file, tampered header, or
conflicting purge checkpoint stops the restore before it changes local data.
Restoring an older snapshot preserves known document purges, founders, identity
pins, grant retirements, security incidents, and the device's own
[checkpoints](./glossary/sync.md#checkpoint).

### What a restore does not take from the file

Anybody can write a backup file. The app checks the signatures of what the server
sends once, and then stores it as verified. A row in a file proves no such check,
so exports leave the following out, and a restore ignores it in a file that has
it:

- **Policies and access manifests:** who is in a group, which keys a group has,
  and who may open a folder. They start empty after a restore. The next sync
  reads them from the server again and compares them with the device's own
  checkpoints. Until then the device opens and edits the notes that it holds,
  but it shares nothing and changes no group.
- **How far the server had got:** see [below](#how-far-the-server-had-got).
- **Which root folder is the user's:** new notes go there. Cached
  `verified_session_roots` bindings are device-local: exports leave them out,
  any `verified_session_roots` rows inside a backup file are ignored, and a
  device that has already synced keeps its own verified pins on restore (so
  shared-organization root pins are never weakened). Instead, a backup carries
  the user's ML-DSA-87-signed epoch-1 `container.create` statement
  (`personal_root_proofs`), merged on restore: on a device that has already
  signed in, an older or tampered file never removes a valid proof this device
  already holds (before first sign-in, an existing proof is kept whenever the
  file lacks one). The engine cryptographically verifies each proof offline
  against the unlocked local identity's own root signing public key. Upgraded
  installs backfill `personal_root_proofs` from stored verified manifests or one
  background root check. If no valid proof matches (or the file lacks the
  personal root folder), a new device opens a new local folder until the next
  sign-in verifies the root from the server.
  The content then moves to the real one. A note in it is sent when the user has
  confirmed its new place.
- **Whom the user has checked:** a file can bring the identities of other people,
  but not that the user has verified them. On a new device the user opens their
  [identity links](./glossary/principals.md#identity-link) again. The sign-in
  recognizes the user's own identity.
- **A group change or a new organization that the server has not answered:** the
  device keeps its own and sends it again. One in a file could be months old, and
  is never sent.
- **Moves and links that waited to be synced:** see [below](#what-waits-in-the-file).
- **The directory of an organization:** its people, groups and grants are read
  again when they are next needed.
- **How far the folders were read:** the server lists all of them again at the
  first sync. Until then a folder or note is shown where the file has it, and then
  where the server has it. If sync is running, it starts over right after the
  restore, and first asks which organizations are paused: until then the file
  says so. Answers to requests from before it are dropped, as they are about rows
  that are gone. A change to a group or a share that waits for one ends with an
  error, which says whether the server may have made the change.
- **How a table is defined:** a definition can carry rules that keep a row from
  being changed. The rows go into the tables and indexes that this version of the
  app defines, after they are migrated. A table that it does not know is left out.

A folder's name is content, like the text of a note. Both come from the file, and
stay as they are there until somebody changes them. The
[waiting work](#what-waits-in-the-file) that is kept comes from the file as well.
The tables that a restore ignores are listed in
[`device_tables.rs`](../packages/core/crates/tearleads-client/src/backup/device_tables.rs),
and the definitions are replaced in
[`own_definitions.rs`](../packages/core/crates/tearleads-engine/src/backup/own_definitions.rs).

### How far the server had got

A backup contains the device's [checkpoints](./glossary/sync.md#checkpoint): the
last state that it had verified of each folder, note and group. A device refuses
everything older than its checkpoint. If it took one from a file, a wrong number
in the file would stop an honest server for good. So a restore keeps the
device's own checkpoints as they are, and puts what the file says beyond them
into a table of its own, `restored_checkpoints`. It is not part of a later
backup, and the next restore replaces it.

The device compares the next state that it verifies with that table:

- **It is the state that the file names, or its history contains that one:** the
  row goes.
- **It contradicts the file,** because it is older, is another state at the same
  place, or belongs to another organization: the device follows the server and
  records one incident with the operation `backup.checkpoint` and both hashes.
  The row goes. System Monitor's Security tab says that a restored backup is the
  reason.
- **It is later, and the history does not show the place that the file names:**
  the row waits.
- **It is older, but the server did not give it as its newest state,** such as a
  folder in the proof of a deletion: the row waits.

This gives up a protection. After a restore on a new device, the server can show
an older state of a group, which still lists a person who was removed since, and
the device may wrap new keys for that person. The incident says so afterwards,
but does not prevent it. A device that is set up from the recovery key has [the
same limit](./security-guarantees/boundaries.md#rollback-and-split-view). A
restore on a device that has synced before does not weaken what it knows itself.

If the file names another state at exactly the place of the device's own
checkpoint, the restore is refused, and nothing changes.

### What waits in the file

The device signs what it sends, and anybody can have written the file. So a
restore drops waiting work that gives the people of a folder what the server or
this device already has. It keeps what brings something new, as all of that comes
from the file.

| Waiting work | After a restore |
| --- | --- |
| A folder or note that was moved, or linked to another folder | Dropped. It is shown where it was before, or where the file has it if the file lacks the old folder. The app says how many moves and links it left out. The first sync then shows where the server has it |
| A new folder or note | Kept and sent. If the server already has one with that ID, it stays where the server has it |
| An edit of a note | Kept and sent. If the file shows the note in another place than the one where the edit was made, the edit waits until the user confirms the place |
| An attachment | Kept and sent if its content is in the file, or if this device already had it waiting in the same note. The upload starts anew, with a new key. Otherwise it is dropped, and the app says how many files it left out |
| The removal of an attachment | Kept and sent. It names no file of this device any more, unless the same note had it here too |

A file can use the local ID of one note for another. So "the same note" is the one
with the same ID on the server. For a note that the server does not have yet, it
is the one in the same folders.

The rules are in
[`waiting_moves.rs`](../packages/core/crates/tearleads-engine/src/backup/waiting_moves.rs)
and
[`waiting_work.rs`](../packages/core/crates/tearleads-engine/src/backup/waiting_work.rs).

### Interaction with billing-purge recovery

Because personal-organization
[billing-purge recovery](./developer/billing/billing-purge-recovery.md)
derives fresh container and document IDs for the replacement organization:

- **Owner device restoring a pre-purge backup.** Restoring an older backup of a
  purged personal organization keeps all local Loro history and trust anchors
  intact. Running `recoverPurgedOrganization` from that restored database
  derives the same deterministic replacement IDs (using the owner's enrolled
  user-key epoch secret and the replacement organization ID), rotates
  `peer_salt` for post-purge edits, and republishes pre-purge history with
  `recoveryRepublish: true` so the restored history merges into the replacement
  organization without peer-ownership conflicts.
- **Re-invited member restoring a pre-purge backup.** A non-owner member's
  archived pre-purge folders and documents keep their old IDs and old
  organization scope, which stay disjoint from the replacement organization's
  freshly derived IDs. Restoring a pre-purge backup does not rebind old CRDT
  streams onto recreated folders or collide with re-shared documents; re-shared
  folders hydrate as fresh shares alongside the archived pre-purge local copy.

The SDK streams each verified attachment into the local blob store, then
rebuilds and migrates the database inside a SQLite transaction. Restoring a v19
backup taken before local schema step 25 forward-migrates its local schema
inside that same transaction: schema step 22 drops the retired pre-C1
`document_rotation_availability` and `document_staged_baseline_uploads` tables
and clears legacy `rotation` Loro window markers, schema step 23 adds
typed refusal columns (`documents.sync_failure_code` and
`local_intents.failure_code`) that travel with queued work in backups, schema
step 24 adds the device-local `local_sync_notices` table (excluded from exports
and restores alongside `folders_left_out` and device enrollment state), and
schema step 25 adds
`documents.restored_from_backup`. Backups leave out `local_repairs`, which notes
the corrections made to rows that an earlier build stored wrongly: a restore
empties it and corrects the restored rows again. Backups also leave out
`document_orphan_blob_reclaims`, the attachment files that are to be deleted,
and a restore empties it, because the history of a restored note can need such a
file. Before committing the restore, the SDK reconciles restored remote-backed
documents against retained `document_purge_checkpoints` (detaching
already-purged documents read-only into Recovery as `remotely_purged`) and marks
the remaining documents with `restored_from_backup = 1` so a first
online sync preserves copies of documents purged since the backup was taken
instead of silently wiping them. A new note loses the flag when the server has
created it or knows it already. The others keep it until they are purged. The
same transaction gives every restored record a new [peer id
salt](sync/peer-ownership.md), because the device may have sent edits since the
backup that the restored history does not know. If that transaction fails,
SQLite rolls it back and the SDK attempts to undo each attachment write. Only
the bytes included in the file can be recovered from it.
[Database restore](../packages/core/crates/tearleads-engine/src/backup/database.rs),
[restore pipeline](../packages/core/crates/tearleads-engine/src/backup/pipeline.rs),
and [purge checkpoint rules](../formal/tla/backup-restore/TerminalAnchors.md).

## Command-line backup and restore

The native Rust [`tearleads-cli`](../packages/core/crates/tearleads-cli/README.md)
([`cmd_backup.rs`](../packages/core/crates/tearleads-cli/src/cmd_backup.rs))
and [`scripts/dev/`](../scripts/dev/) launchers stream `.tbu` v19 archives
chunk by chunk (5 MiB parts) directly to and from disk with no 256 MiB ceiling:

```sh
# Sync account (including missing attachments) and export an encrypted .tbu archive
bun run tearleads backup ./my-account.tbu --env production
scripts/dev/backup.sh prod ./my-account.tbu

# Export from the saved local CLI store offline, or omit attachments / encryption
bun run tearleads backup --offline --no-blobs --no-password

# Inspect header and manifest summary without modifying local storage
bun run tearleads restore ./my-account.tbu --inspect
scripts/dev/restore.sh prod ./my-account.tbu --inspect

# Restore into the saved CLI identity's encrypted local store
bun run tearleads restore ./my-account.tbu --env production
scripts/dev/restore.sh prod ./my-account.tbu
```

See [`tearleads-cli` commands](../packages/core/crates/tearleads-cli/README.md#commands)
for all CLI options (`--identity`, `--offline`, `--org`, `--no-blobs`,
`--no-password`, `--force`, `--inspect`, and `--ephemeral`). Only
`tearleads-engine-wasm` retains the 256 MiB in-memory archive ceiling
([hard limits](./limits-hard.md#local-backups)).
