//! Typed argument data structures for the native `tearleads` CLI.

use std::path::PathBuf;

use tearleads_host::targets::TargetName;

/// Global flags accepted across Tearleads CLI subcommands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct GlobalOptions {
    /// Deployment target (`production`, `staging`, `development`).
    pub(crate) target: TargetName,
    /// Optional saved identity selector (label or unique `>= 4`-char hex prefix).
    pub(crate) identity: Option<String>,
    /// Optional explicit API origin override (requires `--key-stdin`).
    pub(crate) api_url: Option<String>,
    /// Read a one-time recovery key from stdin instead of OS Keychain.
    pub(crate) key_stdin: bool,
    /// Use an ephemeral in-memory store and leave nothing on disk (`--ephemeral`).
    pub(crate) ephemeral: bool,
    /// Emit timestamped phase and HTTP timing traces to stderr (`--trace`).
    pub(crate) trace: bool,
    /// Optional organization filter (`--org <id>`).
    pub(crate) org: Option<String>,
}

impl Default for GlobalOptions {
    fn default() -> Self {
        Self {
            target: TargetName::Production,
            identity: None,
            api_url: None,
            key_stdin: false,
            ephemeral: false,
            trace: false,
            org: None,
        }
    }
}

/// Sub-action for `tearleads storage <action>`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StorageAction {
    /// Print target data directory path.
    Path,
    /// Print SQLite and blob inventory for each saved store.
    Status,
    /// Remove local encrypted data stores for `--env` under `StoreLock`.
    Clear,
}

/// Sub-action for `tearleads history <action>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum HistoryCommand {
    /// Stream and cryptographically verify a document's full signed history.
    Verify {
        /// VFS path, local document ID, or server document ID.
        target: String,
        /// Emit structured JSON output instead of human-readable text.
        json: bool,
    },
}

/// Sub-action for `tearleads provenance <action>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ProvenanceCommand {
    /// Export and self-verify a strict-witnessed `.tlproof` v1 provenance bundle.
    Export {
        /// VFS path, local document ID, or server document ID.
        target: String,
        /// Destination `.tlproof` file path (`-o` / `--output`).
        output: PathBuf,
        /// Optional pinned transparency trust manifest JSON file (`--trust-manifest`).
        trust_manifest: Option<PathBuf>,
        /// Overwrite an existing output file (`--force`).
        force: bool,
        /// Emit structured JSON summary instead of human-readable text.
        json: bool,
    },
    /// Cryptographically verify a `.tlproof` v1 provenance bundle offline.
    Verify {
        /// Path to the `.tlproof` v1 bundle file.
        bundle: PathBuf,
        /// Optional pinned transparency trust manifest JSON file (`--trust-manifest`).
        trust_manifest: Option<PathBuf>,
        /// Emit structured JSON report instead of human-readable text.
        json: bool,
    },
}

/// Sub-action for `tearleads transparency <action>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TransparencyCommand {
    /// Offline-validate a versioned `TransparencyTrustManifest` JSON file or env var.
    VerifyManifest {
        /// Optional pinned transparency trust manifest JSON file (`--trust-manifest`).
        trust_manifest: Option<PathBuf>,
        /// Emit structured JSON summary instead of human-readable text.
        json: bool,
    },
    /// Inspect durable per-log anti-rollback pins stored in local SQLite.
    Pins {
        /// Emit structured JSON summary instead of human-readable text.
        json: bool,
    },
    /// Independently audit pinned transparency logs against live API endpoints.
    Audit {
        /// Optional pinned transparency trust manifest JSON file (`--trust-manifest`).
        trust_manifest: Option<PathBuf>,
        /// Emit structured JSON report instead of human-readable text.
        json: bool,
    },
}

/// Sub-action for `tearleads fs <action>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum FsCommand {
    /// List entries inside a VFS directory (defaults to `/`).
    Ls {
        /// Absolute VFS path.
        path: String,
    },
    /// Inspect POSIX attributes of a VFS node.
    Stat {
        /// Absolute VFS path.
        path: String,
    },
    /// Stream file or decrypted attachment bytes to stdout.
    Cat {
        /// Absolute VFS file path.
        path: String,
    },
    /// Print recursive indented directory tree (defaults to `/`).
    Tree {
        /// Absolute VFS root path.
        path: String,
    },
    /// Export a VFS subtree safely onto the host filesystem (`0700`/`0600`).
    Export {
        /// Source VFS directory path.
        vfs_path: String,
        /// Destination host directory path.
        dest_dir: PathBuf,
    },
    /// Update an existing server-bound Markdown note in place from stdin.
    UpdateNote {
        /// Target VFS folder path.
        folder_path: String,
        /// Target note filename (e.g. `Daily Log.md`).
        file_name: String,
    },
}

/// Parsed CLI subcommand and its specific flags/operands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Command {
    /// Print usage text.
    Help,
    /// Print binary version.
    Version,
    /// Authenticate a recovery key and save it to OS Keychain.
    Login {
        /// Optional human-friendly local label (`--label`).
        label: Option<String>,
    },
    /// Register a new account for a recovery key and save it to OS Keychain.
    Register {
        /// Optional human-friendly local label (`--label`).
        label: Option<String>,
        /// Accept the current Privacy Policy and Terms of Service non-interactively (`--accept-terms`).
        accept_terms: bool,
    },
    /// List saved identities for `--env`.
    Identities,
    /// Switch active saved identity for `--env`.
    Switch {
        /// Exact label or unique `>= 4`-char hex fingerprint prefix.
        selector: String,
    },
    /// Remove one saved identity (or `--all`) and its local store.
    Logout {
        /// Optional explicit selector (defaults to active identity).
        selector: Option<String>,
        /// Remove every saved identity for `--env`.
        all: bool,
    },
    /// Authenticate and print signed-in user ID, fingerprint, and organization.
    Whoami,
    /// Authenticate and list organization memberships.
    Orgs,
    /// Sync (unless `--offline`) and list container folder tree.
    Ls {
        /// Read cached containers from the local encrypted store without contacting the API.
        offline: bool,
    },
    /// Sync account (unless `--offline`) and export as a `.tbu` v19 backup archive.
    Backup {
        /// Optional explicit output file path (defaults to manifest filename).
        output: Option<PathBuf>,
        /// Export directly from the local persistent store without contacting the API.
        offline: bool,
        /// Exclude attachment blobs from archive (and skip attachment downloads when online).
        no_blobs: bool,
        /// Write unencrypted `.tbu` archive instead of prompting for a password.
        no_password: bool,
        /// Overwrite existing output file if present.
        force: bool,
    },
    /// Inspect or restore a `.tbu` v19 backup archive.
    Restore {
        /// Path to the `.tbu` archive file.
        archive: PathBuf,
        /// Inspect header and manifest summary without modifying local storage.
        inspect: bool,
        /// Allow replacing existing local store data without interactive prompt.
        force: bool,
    },
    /// Inspect or clear local encrypted storage directories.
    Storage(StorageAction),
    /// Interact with the mountable Virtual Filesystem projection.
    Fs(FsCommand),
    /// Inspect verified local/synced provenance for a container, document, or blob.
    Attribution {
        /// VFS path, container ID, local/server document ID, blob ID, or storage key.
        target: String,
        /// Read directly from the local encrypted store without syncing from the API.
        offline: bool,
        /// Emit structured JSON output instead of human-readable text.
        json: bool,
    },
    /// Inspect or cryptographically verify document update history.
    History(HistoryCommand),
    /// Export or offline-verify `.tlproof` v1 cryptographic provenance bundles.
    Provenance(ProvenanceCommand),
    /// Verify manifests, inspect pins, or independently audit transparency logs.
    Transparency(TransparencyCommand),
    /// Restore a matrix-secrets directory into a new folder under the personal root.
    RestoreMatrixSecrets {
        /// Local matrix-secrets directory path to read.
        directory: PathBuf,
        /// Optional override name for the created top-level folder (`--name`).
        name: Option<String>,
    },
    /// Export a folder tree back into a new or empty matrix-secrets directory.
    ExportMatrixSecrets {
        /// Destination directory path (must be absent or empty).
        directory: PathBuf,
        /// Optional folder name or ID to export (`--name`).
        name: Option<String>,
    },
    /// Decrypt a `KeePass` `.kdbx` database and restore it into a new folder.
    RestoreKeepass {
        /// Local `.kdbx` file path to decrypt and upload.
        file: PathBuf,
        /// Optional override name for the created top-level folder (`--name`).
        name: Option<String>,
        /// Optional `KeePass` key file path (`--key-file`).
        key_file: Option<PathBuf>,
    },
    /// Export a folder's passcodes into a new KDBX 4 `.kdbx` database file.
    ExportKeepass {
        /// Destination `.kdbx` file path (must not exist).
        file: PathBuf,
        /// Optional folder name or ID to export (`--name`).
        name: Option<String>,
        /// Optional `KeePass` key file path to combine into the database key (`--key-file`).
        key_file: Option<PathBuf>,
    },
    /// Import the pinned Continuity dataset into the signed-in personal root.
    Seed {
        /// Also provision derived roster members, groups, folder grants, and member additions.
        roster: bool,
        /// Accept the Privacy Policy and Terms of Service for derived member accounts non-interactively.
        accept_terms: bool,
        /// Optional Continuity dataset directory override (`--dataset-dir`).
        dataset_dir: Option<PathBuf>,
    },
    /// Discover Continuity fixtures from an empty ephemeral store and verify content & bytes.
    VerifySeed {
        /// Optional Continuity dataset directory override (`--dataset-dir`).
        dataset_dir: Option<PathBuf>,
    },
    /// Seed remote and local sync-refusal/recovery fixtures and export a `.tbu` archive.
    SeedSyncRefusals {
        /// Optional output file or directory path (defaults to timestamped `.tbu` in cwd).
        output: Option<PathBuf>,
        /// Write an unencrypted `.tbu` archive instead of prompting for a password.
        no_password: bool,
        /// Overwrite an existing output `.tbu` file.
        force: bool,
        /// Skip creating remote refusal/collaborator fixtures; export local fixtures only.
        skip_remote: bool,
        /// Accept the Privacy Policy and Terms of Service for the derived collaborator account.
        accept_terms: bool,
    },
}

/// Fully parsed command invocation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ParsedCli {
    /// Global options.
    pub(crate) global: GlobalOptions,
    /// Command to execute.
    pub(crate) command: Command,
}
