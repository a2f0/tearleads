//! Platform-aware local data directory resolution, private (`0700`) directory
//! creation with symlink refusal, store inventory, and store clearing matching
//! `packages/cli/src/storage/storagePaths.ts`.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use crate::error::HostError;
use crate::targets::{TargetName, is_signing_fingerprint};

/// Environment inputs for deterministic data-directory resolution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DataDirEnv {
    /// Optional `TEARLEADS_DATA_DIR` override (must be absolute when set).
    pub tearleads_data_dir: Option<String>,
    /// Optional `XDG_DATA_HOME` override on Linux (ignored if relative).
    pub xdg_data_home: Option<String>,
    /// User home directory (`HOME`).
    pub home_dir: Option<PathBuf>,
    /// Platform tag (`"macos"`, `"linux"`, etc. matching `std::env::consts::OS`).
    pub os: String,
}

impl DataDirEnv {
    /// Captures the current process environment (`TEARLEADS_DATA_DIR`,
    /// `XDG_DATA_HOME`, `HOME`, and `std::env::consts::OS`).
    #[must_use]
    pub fn from_process() -> Self {
        Self {
            tearleads_data_dir: std::env::var("TEARLEADS_DATA_DIR")
                .ok()
                .filter(|v| !v.is_empty()),
            xdg_data_home: std::env::var("XDG_DATA_HOME")
                .ok()
                .filter(|v| !v.is_empty()),
            home_dir: std::env::var_os("HOME").map(PathBuf::from),
            os: std::env::consts::OS.to_owned(),
        }
    }
}

/// Resolves the local Tearleads CLI data directory for `env`, matching
/// `resolveDataDir` in `packages/cli/src/storage/storagePaths.ts`.
///
/// # Errors
/// Returns [`HostError::InvalidInput`] if `TEARLEADS_DATA_DIR` is relative or
/// if the platform has no resolvable home/data directory.
pub fn resolve_data_dir_with_env(env: &DataDirEnv) -> Result<PathBuf, HostError> {
    if let Some(ref override_dir) = env.tearleads_data_dir {
        let path = PathBuf::from(override_dir);
        if !path.is_absolute() {
            return Err(HostError::InvalidInput(
                "TEARLEADS_DATA_DIR must be an absolute path.".to_owned(),
            ));
        }
        return Ok(path);
    }
    if env.os == "macos" {
        let home = env.home_dir.as_ref().ok_or_else(|| {
            HostError::InvalidInput("HOME is not set; set TEARLEADS_DATA_DIR.".to_owned())
        })?;
        return Ok(home
            .join("Library")
            .join("Application Support")
            .join("tearleads")
            .join("cli"));
    }
    if env.os == "linux" {
        let xdg_abs = env
            .xdg_data_home
            .as_ref()
            .map(PathBuf::from)
            .filter(|p| p.is_absolute());
        let base = if let Some(xdg) = xdg_abs {
            xdg
        } else {
            let home = env.home_dir.as_ref().ok_or_else(|| {
                HostError::InvalidInput(
                    "HOME is not set; set TEARLEADS_DATA_DIR or XDG_DATA_HOME.".to_owned(),
                )
            })?;
            home.join(".local").join("share")
        };
        return Ok(base.join("tearleads").join("cli"));
    }
    Err(HostError::InvalidInput(format!(
        "unsupported platform '{}' without TEARLEADS_DATA_DIR",
        env.os
    )))
}

/// Resolves the local Tearleads data directory from the current process environment.
///
/// # Errors
/// Returns [`HostError::InvalidInput`] if `TEARLEADS_DATA_DIR` is relative or
/// no default directory can be determined.
pub fn resolve_data_dir() -> Result<PathBuf, HostError> {
    resolve_data_dir_with_env(&DataDirEnv::from_process())
}

/// Canonical on-disk layout for one identity's local encrypted store.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreLocation {
    /// Directory containing this identity's store (`<dataDir>/<target>/<fp>`).
    pub directory: PathBuf,
    /// Encrypted `SQLite3MultipleCiphers` database file (`state.db`).
    pub database_file: PathBuf,
    /// Encrypted attachment blob directory (`blobs/`).
    pub blob_directory: PathBuf,
    /// Store lock file path (`lock`).
    pub lock_file: PathBuf,
    /// 64-char lowercase hex signing fingerprint naming this store.
    pub signing_fingerprint: String,
}

/// Directory holding all per-identity stores for `target`.
#[must_use]
pub fn target_directory(data_dir: &Path, target: TargetName) -> PathBuf {
    data_dir.join(target.as_str())
}

/// Computes the [`StoreLocation`] for `(data_dir, target, signing_fingerprint)`.
///
/// # Errors
/// Returns [`HostError::InvalidInput`] if `signing_fingerprint` is not 64
/// lowercase hex characters.
pub fn store_location(
    data_dir: &Path,
    target: TargetName,
    signing_fingerprint: &str,
) -> Result<StoreLocation, HostError> {
    if !is_signing_fingerprint(signing_fingerprint) {
        return Err(HostError::InvalidInput(
            "A store is named for a 64-character lowercase hex signing fingerprint.".to_owned(),
        ));
    }
    let directory = target_directory(data_dir, target).join(signing_fingerprint);
    Ok(StoreLocation {
        blob_directory: directory.join("blobs"),
        database_file: directory.join("state.db"),
        lock_file: directory.join("lock"),
        directory,
        signing_fingerprint: signing_fingerprint.to_owned(),
    })
}

fn create_private_dir_once(directory: &Path) -> Result<bool, std::io::Error> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    match builder.create(directory) {
        Ok(()) => Ok(true),
        Err(err) if err.kind() == ErrorKind::AlreadyExists => Ok(false),
        Err(err) => Err(err),
    }
}

/// Ensures `directory` exists as a real directory (refusing symlinks) and has
/// owner-only (`0700`) permissions on Unix.
///
/// # Errors
/// Returns [`HostError::InvalidInput`] if `directory` is a symlink or file, or
/// [`HostError::Io`] on filesystem failure.
pub fn ensure_private_directory(directory: &Path) -> Result<(), HostError> {
    let _ = create_private_dir_once(directory)?;
    let meta = fs::symlink_metadata(directory)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(HostError::InvalidInput(format!(
            "{} is not a real directory; local data must be in one.",
            directory.display()
        )));
    }
    enforce_owner_only_dir_mode(directory, &meta)?;
    Ok(())
}

#[cfg(unix)]
fn enforce_owner_only_dir_mode(directory: &Path, meta: &fs::Metadata) -> Result<(), HostError> {
    use std::os::unix::fs::PermissionsExt;
    if (meta.permissions().mode() & 0o077) != 0 {
        fs::set_permissions(directory, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

#[cfg(not(unix))]
fn enforce_owner_only_dir_mode(_directory: &Path, _meta: &fs::Metadata) -> Result<(), HostError> {
    Ok(())
}

/// Ensures `directory` exists as a real directory (refusing symlinks). When
/// `directory` did not exist yet, creates it with owner-only (`0700`) mode on
/// Unix; if it already existed, leaves the caller's existing permissions intact.
///
/// # Errors
/// Returns [`HostError::InvalidInput`] if `directory` is a symlink or file, or
/// [`HostError::Io`] on filesystem failure.
pub fn ensure_export_directory(directory: &Path) -> Result<(), HostError> {
    let created = create_private_dir_once(directory)?;
    let meta = fs::symlink_metadata(directory)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(HostError::InvalidInput(format!(
            "{} is not a real directory; refusing to write through it.",
            directory.display()
        )));
    }
    if created {
        enforce_owner_only_dir_mode(directory, &meta)?;
    }
    Ok(())
}

/// Creates the private (`0700`) directory hierarchy for `location`, rejecting
/// symlinks at `data_dir`, the target directory, the identity directory, and
/// the blob directory.
///
/// # Errors
/// Returns [`HostError`] if any path is a symlink or cannot be created.
pub fn ensure_store_directories(
    data_dir: &Path,
    target: TargetName,
    location: &StoreLocation,
) -> Result<(), HostError> {
    let existed = match fs::symlink_metadata(data_dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(HostError::InvalidInput(format!(
                    "{} is not a real directory; local data must be in one.",
                    data_dir.display()
                )));
            }
            true
        }
        Err(err) if err.kind() == ErrorKind::NotFound => false,
        Err(err) => return Err(HostError::Io(err)),
    };
    if !existed {
        fs::create_dir_all(data_dir)?;
        let meta = fs::symlink_metadata(data_dir)?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(HostError::InvalidInput(format!(
                "{} is not a real directory; local data must be in one.",
                data_dir.display()
            )));
        }
        enforce_owner_only_dir_mode(data_dir, &meta)?;
    }
    ensure_private_directory(&target_directory(data_dir, target))?;
    ensure_private_directory(&location.directory)?;
    ensure_private_directory(&location.blob_directory)?;
    Ok(())
}

/// Lists all valid fingerprint-named stores saved for `target` in canonical
/// ascending fingerprint order. Refuses if the target directory is a symlink.
///
/// # Errors
/// Returns [`HostError`] on symlink refusal or directory read failure.
pub fn list_stores(data_dir: &Path, target: TargetName) -> Result<Vec<StoreLocation>, HostError> {
    let dir = target_directory(data_dir, target);
    let meta = match fs::symlink_metadata(&dir) {
        Ok(m) => m,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(HostError::Io(err)),
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(HostError::InvalidInput(format!(
            "{} is not a real directory; local data must be in one.",
            dir.display()
        )));
    }
    let mut names = Vec::new();
    for entry in fs::read_dir(&dir)? {
        let entry = entry?;
        let ft = entry.file_type()?;
        if !ft.is_dir() || ft.is_symlink() {
            continue;
        }
        if let Some(name) = entry.file_name().to_str()
            && is_signing_fingerprint(name)
        {
            names.push(name.to_owned());
        }
    }
    names.sort();
    names
        .into_iter()
        .map(|fp| store_location(data_dir, target, &fp))
        .collect()
}

/// Disk-usage inventory for one identity's local store.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreInventory {
    /// Store location metadata.
    pub location: StoreLocation,
    /// Size of `state.db` in bytes (`0` if absent).
    pub database_bytes: u64,
    /// Count of regular `.blob` files in `blobs/`.
    pub blob_count: u64,
    /// Cumulative size of regular files in `blobs/`.
    pub blob_bytes: u64,
    /// Total bytes (`database_bytes + blob_bytes`).
    pub total_bytes: u64,
}

/// Inspects on-disk SQLite and blob usage for `location`.
///
/// # Errors
/// Returns [`HostError`] if any store path is a symlink or cannot be inspected.
pub fn inspect_store(location: &StoreLocation) -> Result<StoreInventory, HostError> {
    let database_bytes = match fs::symlink_metadata(&location.database_file) {
        Ok(m) if !m.file_type().is_symlink() && m.is_file() => m.len(),
        Ok(_) => {
            return Err(HostError::InvalidInput(format!(
                "{} is not a regular file",
                location.database_file.display()
            )));
        }
        Err(err) if err.kind() == ErrorKind::NotFound => 0,
        Err(err) => return Err(HostError::Io(err)),
    };

    let mut blob_count = 0_u64;
    let mut blob_bytes = 0_u64;
    match fs::symlink_metadata(&location.blob_directory) {
        Ok(m) if m.file_type().is_symlink() || !m.is_dir() => {
            return Err(HostError::InvalidInput(format!(
                "{} is not a real directory",
                location.blob_directory.display()
            )));
        }
        Ok(_) => {
            for entry in fs::read_dir(&location.blob_directory)? {
                let entry = entry?;
                let meta = fs::symlink_metadata(entry.path())?;
                if meta.file_type().is_symlink() || !meta.is_file() {
                    continue;
                }
                if entry.file_name().to_str().is_some_and(|n| {
                    Path::new(n)
                        .extension()
                        .is_some_and(|ext| ext.eq_ignore_ascii_case("blob"))
                }) {
                    blob_count = blob_count.saturating_add(1);
                    blob_bytes = blob_bytes.saturating_add(meta.len());
                }
            }
        }
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(err) => return Err(HostError::Io(err)),
    }

    Ok(StoreInventory {
        location: location.clone(),
        database_bytes,
        blob_count,
        blob_bytes,
        total_bytes: database_bytes.saturating_add(blob_bytes),
    })
}

/// Removes one identity's local store directory if it is a real directory
/// (never traversing a symlink). Returns `true` if a store was removed.
///
/// # Errors
/// Returns [`HostError`] if the store path is a symlink or deletion fails.
pub fn clear_store(location: &StoreLocation) -> Result<bool, HostError> {
    let meta = match fs::symlink_metadata(&location.directory) {
        Ok(m) => m,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(HostError::Io(err)),
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(HostError::InvalidInput(format!(
            "refusing to remove non-directory store path {}",
            location.directory.display()
        )));
    }
    fs::remove_dir_all(&location.directory)?;
    Ok(true)
}

/// Removes every valid fingerprint-named store under `(data_dir, target)`,
/// returning the number of stores deleted.
///
/// # Errors
/// Returns [`HostError`] on symlink refusal or removal failure.
pub fn clear_target_stores(data_dir: &Path, target: TargetName) -> Result<usize, HostError> {
    let stores = list_stores(data_dir, target)?;
    let mut removed = 0_usize;
    for loc in &stores {
        if clear_store(loc)? {
            removed = removed.saturating_add(1);
        }
    }
    Ok(removed)
}
