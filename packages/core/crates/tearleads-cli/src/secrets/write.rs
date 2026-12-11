//! Safe non-overwriting matrix-secrets exporter (`writeMatrixSecrets.ts` parity):
//! validates every entry name and case+NFC disk collision upfront, verifies the
//! target directory is absent or empty, creates folders `0700` and files `0600`
//! with `O_CREAT | O_EXCL | O_NOFOLLOW`.

use std::collections::BTreeMap;
use std::fs::{self, DirBuilder, OpenOptions};
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};

use unicode_normalization::UnicodeNormalization;

use crate::error::CliError;
use crate::secrets::MatrixSecretsOutputFolder;

const MAX_NAME_BYTES: usize = 255;

/// Validated export target information returned by [`check_matrix_secrets_target`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct MatrixSecretsTarget {
    /// Directory basename (after resolving symlinks if existing).
    pub(crate) name: String,
}

fn child_path(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_owned()
    } else {
        format!("{parent}/{name}")
    }
}

fn is_valid_entry_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains('/')
        && !name.as_bytes().contains(&0)
        && name.len() <= MAX_NAME_BYTES
}

/// Canonical disk-collision key matching macOS APFS/HFS+ (NFC + lowercase).
fn disk_collision_key(name: &str) -> String {
    name.nfc().collect::<String>().to_lowercase()
}

/// Validates every filename and folder name in `folder` and checks for sibling
/// case/NFC collisions without touching disk.
///
/// # Errors
/// Returns [`CliError::Runtime`] on invalid entry names or case/NFC collisions.
pub(crate) fn check_output_contents(
    folder: &MatrixSecretsOutputFolder,
    rel_path: &str,
) -> Result<(), CliError> {
    let mut seen: BTreeMap<String, String> = BTreeMap::new();
    let names = folder
        .files
        .iter()
        .map(|f| f.name.as_str())
        .chain(folder.folders.iter().map(|d| d.name.as_str()));
    for name in names {
        let at = child_path(rel_path, name);
        if !is_valid_entry_name(name) {
            let quoted = serde_json::to_string(&at).unwrap_or_else(|_| format!("{at:?}"));
            return Err(CliError::Runtime(format!(
                "{quoted} cannot be written: a file or folder name must be one path segment, not . or .., with no / and at most {MAX_NAME_BYTES} bytes."
            )));
        }
        let key = disk_collision_key(name);
        if let Some(other) = seen.get(&key) {
            let q_other = serde_json::to_string(&child_path(rel_path, other))
                .unwrap_or_else(|_| format!("{other:?}"));
            let q_at = serde_json::to_string(&at).unwrap_or_else(|_| format!("{at:?}"));
            return Err(CliError::Runtime(format!(
                "{q_other} and {q_at} would be the same file on a disk such as macOS's, which ignores case and how accents are encoded; rename one."
            )));
        }
        let _ = seen.insert(key, name.to_owned());
    }
    for sub in &folder.folders {
        check_output_contents(sub, &child_path(rel_path, &sub.name))?;
    }
    Ok(())
}

/// Lexically resolves `path` against the current working directory so a missing
/// path still yields an absolute path and basename (matching `path.resolve`).
///
/// # Errors
/// Returns [`CliError::Io`] if reading the current working directory fails.
pub(crate) fn resolve_abs_path(path: &Path) -> Result<PathBuf, CliError> {
    let raw = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()?.join(path)
    };
    let mut normalized = PathBuf::new();
    for comp in raw.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                let _ = normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    Ok(normalized)
}

/// Checks that `directory` can accept an export (missing, or an existing empty
/// directory / symlink to an empty directory) without creating anything.
///
/// # Errors
/// Returns [`CliError`] if `directory` is a file, a non-empty directory, or unreadable.
pub(crate) fn check_matrix_secrets_target(
    directory: &Path,
) -> Result<MatrixSecretsTarget, CliError> {
    let display = directory.display().to_string();
    match fs::canonicalize(directory) {
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            let abs = resolve_abs_path(directory)?;
            let name = abs
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or_default()
                .to_owned();
            Ok(MatrixSecretsTarget { name })
        }
        Err(err) => Err(CliError::Io(err)),
        Ok(resolved) => {
            let meta = fs::metadata(&resolved)?;
            if !meta.is_dir() {
                return Err(CliError::Runtime(format!(
                    "{display} is a file; pass a folder to export into."
                )));
            }
            let mut entries = fs::read_dir(&resolved)?;
            if entries.next().is_some() {
                return Err(CliError::Runtime(format!(
                    "{display} is not empty; export into a new or empty folder, so nothing is overwritten."
                )));
            }
            let name = resolved
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or_default()
                .to_owned();
            Ok(MatrixSecretsTarget { name })
        }
    }
}

/// Writes `root` into `directory` safely (`0700` dirs, `0600` files, never
/// overwriting existing entries or following symlinks).
///
/// # Errors
/// Returns [`CliError`] on invalid names, collisions, non-empty target, or I/O failure.
pub(crate) fn write_matrix_secrets(
    directory: &Path,
    root: &MatrixSecretsOutputFolder,
) -> Result<(), CliError> {
    check_output_contents(root, "")?;
    let _ = check_matrix_secrets_target(directory)?;
    create_dir_recursive_private(directory)?;
    let resolved = fs::canonicalize(directory)?;
    if let Err(err) = write_folder_contents(&resolved, root) {
        return Err(CliError::Runtime(format!(
            "{err} {} may hold part of the export; empty it, then run the export again.",
            directory.display()
        )));
    }
    Ok(())
}

fn create_dir_recursive_private(dir: &Path) -> Result<(), CliError> {
    let mut builder = DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)?;
    Ok(())
}

fn create_dir_exclusive_private(dir: &Path) -> Result<(), CliError> {
    let mut builder = DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)?;
    Ok(())
}

fn write_file_exclusive_private(path: &Path, bytes: &[u8]) -> Result<(), CliError> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = opts.open(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}

fn write_folder_contents(
    parent_abs: &Path,
    folder: &MatrixSecretsOutputFolder,
) -> Result<(), CliError> {
    for file in &folder.files {
        let target = parent_abs.join(&file.name);
        write_file_exclusive_private(&target, file.content.as_bytes())?;
    }
    for sub in &folder.folders {
        let target = parent_abs.join(&sub.name);
        create_dir_exclusive_private(&target)?;
        write_folder_contents(&target, sub)?;
    }
    Ok(())
}
