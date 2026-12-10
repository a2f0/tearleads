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
[Export workflow](../packages/client-sdk/src/workflows/backup/exportBackup.ts)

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

Three byte-compatible implementations encode and verify `.tbu` v19 archives:
the browser SDK over WebCrypto
([`backupStreamEncoder.ts`](../packages/client-sdk/src/data/backup/backupStreamEncoder.ts),
[`backupStreamDecoder.ts`](../packages/client-sdk/src/data/backup/backupStreamDecoder.ts)),
the TypeScript CLI using native Rust chunk AEAD (`NATIVE_BACKUP_CHUNK_CIPHER` in
[`backupArchiveExport.ts`](../packages/cli/src/backupArchiveExport.ts) and
[`restore.ts`](../packages/cli/src/commands/restore.ts)), and the pure-Rust
`tearleads-engine` pipeline
([`backup/codec.rs`](../packages/core/crates/tearleads-engine/src/backup/codec.rs),
[`backup/pipeline.rs`](../packages/core/crates/tearleads-engine/src/backup/pipeline.rs))
used by the standalone Rust `tearleads-cli` and `tearleads-engine-wasm`
([`commands_backup.rs`](../packages/core/crates/tearleads-engine-wasm/src/commands_backup.rs)).

![The backup password derives a 256-bit key with PBKDF2. The key encrypts each chunk with per-chunk AES-256-GCM, and the outer header records the salt and base IV beside it.](diagrams/backup-file.svg)

## Restore a backup

Restore replaces the active identity's local database. Export a backup first
if you want to keep the current local rows or pending edits. On a new device,
recover the original identity first if you also need its signing keys and
access to synced data.

1. Open **Backup / Restore**, select **Restore**, then **Choose Backup File**.
2. For an encrypted file, enter its backup password and select **Restore
   Backup**. For a trusted passwordless file, select **Restore Unencrypted
   Backup**.
3. When the app reports success, select **Reload App** to reopen the restored
   database and rebuild the local views.

Selecting a file reads only its 56-byte header to check format, version, and
whether a password is required. During restore, the SDK authenticates every
chunk through the final `END` chunk, validates the schema and security anchors,
and checks for purge-pin conflicts before writing any attachment bytes or
touching SQLite. A wrong password, truncated file, tampered header, or
conflicting purge checkpoint stops the restore before it changes local data.
Restoring an older snapshot preserves known document purges, founders, identity
pins, grant retirements, security incidents, and monotone checkpoints.

### Interaction with billing-purge recovery

Because personal-organization
[billing-purge recovery](./developer/billing/billing-purge-recovery.md)
derives fresh container and document IDs for the replacement organization:

- **Owner device restoring a pre-purge backup.** Restoring an older backup of a
  purged personal organization keeps all local Loro history and trust anchors
  intact. Running `recoverPurgedOrganization` from that restored database
  derives the same deterministic replacement IDs (using the owner's enrolled
  user-key epoch secret and the replacement organization ID) and merges the
  restored history into the replacement organization without peer-ownership
  conflicts.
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
and restores alongside device enrollment state), and schema step 25 adds
`documents.restored_from_backup`. Before committing the restore, the SDK
reconciles restored remote-backed documents against retained
`document_purge_checkpoints` (detaching already-purged documents read-only into
Recovery as `remotely_purged`) and marks remaining remote-backed documents with
`restored_from_backup = 1` so a first online sync preserves copies of documents
purged since the backup was taken instead of silently wiping them, clearing the
flag as soon as a living document syncs cleanly. If that transaction fails,
SQLite rolls it back and the SDK attempts to undo each attachment write. Only
the bytes included in the file can be recovered from it.
[Database restore](../packages/client-sdk/src/workflows/backup/backupDatabase.ts),
[restore workflow](../packages/client-sdk/src/workflows/backup/restoreBackup.ts),
and [purge checkpoint rules](../formal/tla/backup-restore/TerminalAnchors.md).

## Command-line backup and restore

The `@tearleads/cli` package and [`scripts/dev/`](../scripts/dev/) launchers
stream `.tbu` v19 archives directly to and from disk:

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

See [CLI backup and restore](../packages/cli/README.md#local-backup-and-restore)
for all `@tearleads/cli` options (`--identity`, `--offline`, `--no-blobs`,
`--no-password`, `--force`, `--inspect`, and `--ephemeral`).

The standalone Rust `tearleads-cli`
([`cmd_backup.rs`](../packages/core/crates/tearleads-cli/src/cmd_backup.rs))
also exports and restores `.tbu` v19 archives over the same on-disk store using
`backup [output-file] [--no-blobs] [--no-password] [--force]` (always exporting
from the local store) and `restore <file.tbu> [--inspect] [--force]`. Unlike the
streaming TypeScript CLI, both standalone Rust `tearleads-cli` and
`tearleads-engine-wasm` currently hold the archive in memory with a symmetric
256 MiB archive ceiling ([hard limits](./limits-hard.md#local-backups)).
