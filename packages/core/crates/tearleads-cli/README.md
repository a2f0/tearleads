# `tearleads-cli` (standalone native Rust CLI)

The zero-Bun native Rust `tearleads` command-line client (backed by
`bun run tearleads` via [`runRustCli.sh`](../../../../scripts/dev/runRustCli.sh)),
built over [`tearleads-host`](../tearleads-host/),
[`tearleads-engine`](../tearleads-engine/),
[`tearleads-client`](../tearleads-client/), and
[`tearleads-core`](../tearleads-core/). It provides encrypted on-disk storage,
native OS keychain credentials, `.tbu` v19 streaming backup/restore, KeePass
and matrix-secrets transfer, Continuity seeding and verification, and a Virtual
Filesystem (`fs`) command group for inspecting, exporting, and updating notes in
place.

## Build and test

From the repository root:

```sh
bun run --cwd packages/core build:cli-rust
bun run --cwd packages/core test:cli-rust
```

The release binary is emitted at
`packages/core/target/release-native/tearleads`.

## Commands

Global flags (`--env production|staging|development`, `--identity <id>`,
`--trace` / `TEARLEADS_TRACE=1`) and command-scoped flags (`--accept-terms` on
`register`, `seed --roster`, and `seed-sync-refusals`; `--label <label>` on
`login` and `register`; `--ephemeral` on online commands; `--key-stdin` and
`--api-url <origin>` on online commands; `--offline` on `ls`, `backup`, and
`attribution`; `--org <id>` on `ls`, `backup`, `attribution`, `history verify`,
`provenance export`, and restore/export commands; `--json` on `attribution`,
`history verify`, `provenance`, and `transparency`; `-o` / `--output` on
`provenance export`; `--trust-manifest` on `provenance export`,
`provenance verify`, `transparency verify-manifest`, and `transparency audit`;
`--name <folder>` on restore/export commands;
`--key-file <path>` on `restore-keepass` and `export-keepass`; `--roster` and
`--dataset-dir <dir>` on `seed`; `--dataset-dir <dir>` on `verify-seed`;
`--no-password`, `--force`, and `--skip-remote` on `seed-sync-refusals`) are
parsed and validated in [`args.rs`](src/args.rs) (validation in [`args_validate.rs`](src/args_validate.rs),
types in [`args_types.rs`](src/args_types.rs)):

| Command | Role |
| --- | --- |
| `login [--label <label>]` | Authenticate a recovery key and store it in the native OS keychain (`com.tearleads.cli.recovery-key` / `com.tearleads.cli.identities`) |
| `register [--label <label>] [--accept-terms]` | Probe sign-in first (reporting cleanly if the recovery key already has an account), otherwise enforce legal-terms agreement (`--accept-terms` required on non-TTY; interactive `"yes"` confirmation on TTY), register via `POST /auth/register` with the provisioned Trash system container and CLI device descriptor, verify by signing in, and save to the OS keychain unless `--key-stdin` or `--api-url` is set |
| `identities` | List saved identities for `--env` and mark the active identity |
| `switch <selector>` | Select active identity by exact label or unique `>= 4`-char hex fingerprint prefix |
| `logout [<selector> \| --all]` | Remove saved recovery key(s) from keychain first, then clear encrypted local data |
| `whoami` | Sign in with ML-DSA-87 challenge auth, print target, optional label, user ID, fingerprint, and default organization, then call `POST /auth/logout` |
| `orgs` | Sign in, list organization memberships, and revoke the session |
| `ls [--org <id>] [--offline]` | Sign in and refresh container folders and display names (or read the local encrypted store with `--offline`) |
| `backup [output-file] [--offline] [--org <id>] [--no-blobs] [--no-password] [--force]` | Sign in, sync the account (skipping paused non-personal orgs and hydrating attachments unless `--no-blobs`), and stream a `.tbu` v19 archive (or export only the local store with `--offline`). With a persistent store, `--org <id>` scopes sync while the archive exports the local store; add `--ephemeral` to isolate the archive to `<id>` |
| `restore <file.tbu> [--inspect] [--force]` | Inspect or restore a `.tbu` v19 archive into the local encrypted store |
| `restore-matrix-secrets <dir> [--name <folder>]` | Walk a matrix-secrets directory safely (`O_NOFOLLOW \| O_NONBLOCK`, skipping dotfiles/links/special/>1 MiB) and upload `.env` documents and `Contents` passcodes into a new folder tree |
| `export-matrix-secrets <dir> [--name <folder>]` | Sync a personal folder via an ephemeral store and write `.env` and `Contents` passcode files safely (`0700`/`0600`, non-overwriting, case+NFC collision guarded) |
| `restore-keepass <file.kdbx> [--name <folder>] [--key-file <path>]` | Decrypt a KDBX 3.1/4 database (AES-256 / ChaCha20, Argon2d/Argon2id / AES-KDF, optional key file, skipping recycle bin) and upload groups and passcodes |
| `export-keepass <file.kdbx> [--name <folder>] [--key-file <path>]` | Sync a personal folder via an ephemeral store and write a new `0600` KDBX 4 (AES-256, Argon2id) database without overwriting existing files |
| `seed [--roster [--accept-terms]] [--dataset-dir <dir>]` | Idempotently seed the pinned `@a2f0/continuity` dataset (or a custom `--dataset-dir` / `TEARLEADS_CONTINUITY_DIR`) into the personal organization — including owner self-contact, organization name, Trash items, folder icons, multi-folder `linkedDocuments`, and `primaryDocument` — and with `--roster`, provision roster members, custom groups, organization co-admins (`admins`), group and direct individual-user folder grants (including `grantedBy` delegated grants committed by signing in as the derived co-admin accounts), collaborative additions, and inbound `externalShares` peer organizations |
| `verify-seed [--dataset-dir <dir>]` | Sync the personal organization into a fresh ephemeral store and verify every expected Continuity owner, root, Contacts, and Trash document, placement, and attachment byte-for-byte (folder icons, links, primary documents, and external shares are not checked) |
| `seed-sync-refusals [output-file] [--no-password] [--force] [--skip-remote] [--accept-terms]` | Seed remote sync-refusal folders and the derived read-only collaborator share (unless `--skip-remote`), populate local SQLite refusal fixtures, and export a `.tbu` v19 backup archive |
| `storage path\|status\|clear` | Show data directory path, inspect SQLite/blob sizes, or clear local data under `StoreLock` |
| `fs ls [path]` | List entries in a VFS directory (default `/`) |
| `fs stat <path>` | Show POSIX-style metadata for a VFS node |
| `fs cat <path>` | Stream document text or decrypted attachment bytes to stdout |
| `fs tree [path]` | Print recursive VFS directory tree (default `/`) |
| `fs export <vfs-path> <dest-dir>` | Export a VFS subtree to disk with `0700` directories and `0600` files |
| `fs update-note <folder-path> <file-name>` | Update an existing server-bound Markdown note in place from stdin |
| `attribution <target> [--offline \| --org <id>] [--json]` | Inspect verified document, folder, blob, or storage-key provenance from local SQLite (or refresh verified metadata online without downloading blob bytes) |
| `history verify <doc-target> [--org <id>] [--json]` | Re-verify every signed write header, Loro oplog span, `PeerClaim`, and authorizing policy/manifest chain from genesis |
| `provenance export <doc-target> -o <file.tlproof> [--trust-manifest <path>] [--org <id>] [--force] [--json]` | Export and self-verify a strict-witnessed `.tlproof` v1 cryptographic provenance bundle (`0600` on disk; contains plaintext document history and unwrapped epoch content encryption keys — treat as sensitive) |
| `provenance verify <bundle.tlproof> [--trust-manifest <path>] [--json]` | Offline-verify a `.tlproof` v1 provenance bundle (signatures, Loro replay, `PeerClaim`, and witnessed STH inclusion; zero network or keychain required) |
| `transparency verify-manifest [--trust-manifest <path>] [--json]` | Offline-validate a versioned `TransparencyTrustManifest` JSON file (or `TEARLEADS_TRANSPARENCY_TRUST_MANIFEST_JSON`) with Rust `tearleads-core` and print key fingerprints, quorum, and genesis anchors |
| `transparency pins [--json]` | Inspect durable per-log anti-rollback checkpoints in `transparency_log_pins` from the encrypted local SQLite store without network calls |
| `transparency audit [--trust-manifest <path>] [--json]` | Independently audit every log pinned in the trust manifest (`globalLog` and `orgShards`) against live `/transparency/logs/{logId}/{checkpoint,proofs/consistency,entries}` routes (ML-DSA-87 signatures, witness quorum/freshness, RFC 9162 consistency proofs, full `0..signedTreeSize` RFC 6962 Merkle root reconstruction, canonical leaf frames, and `tearleads-core` lineage rules) before atomically advancing `transparency_log_pins`. Migrated logs compare `sourceCheckpoint` metadata against the manifest (cross-log verification of imported leaves against the source log is out of scope of single-log audit) |

Passing `--ephemeral`, `--key-stdin`, or `--api-url` runs online commands
against an ephemeral in-memory store (`NativeAccountStore::open_ephemeral`)
that never touches or locks the persistent account store on disk (`register`,
`export-matrix-secrets`, `export-keepass`, `verify-seed`, and
`seed-sync-refusals` always run against an ephemeral in-memory store). Passing
`--trace` or setting `TEARLEADS_TRACE=1` emits timestamped phase spans and
per-endpoint HTTP timings/summaries to stderr. Normal completion revokes the
session via `POST /auth/logout` and cleans up temporary backup files; abrupt
termination (`SIGINT`/`SIGTERM`) exits immediately without running session
revocation or temp-file cleanup.

## On-disk and keychain layout

The CLI uses:

- **Store root:** `TEARLEADS_DATA_DIR`, defaulting to
  `~/Library/Application Support/tearleads/cli` on macOS and
  `${XDG_DATA_HOME:-~/.local/share}/tearleads/cli` on Linux
  ([`disk_paths.rs`](../tearleads-host/src/disk_paths.rs)).
- **Per-identity directory:** `<dataDir>/<target>/<signingFingerprint>/`
  containing ChaCha20 `state.db`, cross-process `lock`, and
  `blobs/<hmacSha256>.blob`.
- **OS keychain services:** `com.tearleads.cli.recovery-key` and
  `com.tearleads.cli.identities` (macOS `Security.framework` / Linux pure-Rust
  D-Bus Secret Service).
- **Optional transparency enforcement:**
  `TEARLEADS_TRANSPARENCY_TRUST_MANIFEST_JSON` accepts a canonical versioned
  transparency trust manifest JSON object (`version`, `tier`, `globalLog`,
  `orgShards`) enforced fail-closed across online sync and admin requests;
  leaving it unset or empty disables proof enforcement, while non-UTF-8 or
  malformed values fail closed.

## Packaging and release

Build, smoke-test, and package a zero-Bun native CLI archive with a verified
`SHA256SUMS.txt` manifest:

```sh
bash packages/core/scripts/packageCliBinary.sh
```

The packaging script ([`packageCliBinary.sh`](../../scripts/packageCliBinary.sh))
compiles `cargo build --locked --profile release-native -p tearleads-cli`
(adding `-C target-feature=+crt-static` on Windows MSVC so `tearleads.exe`
requires no `vcruntime140.dll`), runs `--version` and `--help` smoke tests
(verifying `--require-version-match` on release tags so archive names match
`Cargo.toml`), packages `tearleads-<version>-<target>.tar.gz` (macOS/Linux) or
`.zip` (Windows) into `packages/core/target/cli-dist` (or `--out-dir`), and
writes and verifies `SHA256SUMS.txt`.

The release workflow ([`cli-release.yml`](../../../../.github/workflows/cli-release.yml))
runs on `cli-v*` tags and `workflow_dispatch` with pinned Rust `1.99.1` across
`macos-arm64` (`macos-15`), `linux-x64` (`ubuntu-24.04`), and `windows-x64`
(`windows-2025`), uploading per-target verified archives and publishing all
archives plus a combined verified `SHA256SUMS.txt` to the GitHub Release on tag
pushes.

Platform runtime notes for packaged binaries:

- **Linux (`linux-x64`):** Built on `ubuntu-24.04` against glibc `2.39` using
  statically linked `rustls` (`ring` + WebPKI roots; no system OpenSSL
  dependency).
- **Windows (`windows-x64`):** Statically links the MSVC CRT (no
  `vcruntime140.dll` required). OS credential storage in `tearleads-host`
  currently supports macOS Keychain and Linux Secret Service only, so Windows
  CLI sessions use `--key-stdin` (optionally with `--api-url`) rather than
  saved keychain identities.

## Backup archive streaming

`backup`, `restore`, and `seed-sync-refusals` stream `.tbu` v19 archives chunk
by chunk (5 MiB parts) over positional file I/O with no 256 MiB archive size
cap.
