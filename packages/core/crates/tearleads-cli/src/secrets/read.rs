//! Safe matrix-secrets directory walker (`readMatrixSecrets.ts` parity):
//! follows a symlink on the root argument itself, never follows links inside,
//! skips dotfiles/special files/oversize files, enforces `O_NOFOLLOW | O_NONBLOCK`,
//! and caps total visited entries at `10,000`.

use std::fs::{self, OpenOptions};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use tearleads_core::canonical::compare_canonical_strings;
use tearleads_host::clock_rng::format_utc_iso_ms;

use crate::error::CliError;
use crate::secrets::env_file::is_env_file_name;
use crate::secrets::{
    MATRIX_SECRETS_MAX_ENTRIES, MATRIX_SECRETS_MAX_FILE_BYTES, MatrixSecretsFile,
    MatrixSecretsFileContent, MatrixSecretsFolder, MatrixSecretsSkipped, MatrixSecretsTree,
};

/// Bounds controlling [`read_matrix_secrets_with_options`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct MatrixSecretsReadOptions {
    /// Maximum entry count before aborting the walk.
    pub(crate) max_entries: usize,
    /// Maximum single regular file size in bytes.
    pub(crate) max_file_bytes: usize,
}

impl Default for MatrixSecretsReadOptions {
    fn default() -> Self {
        Self {
            max_entries: MATRIX_SECRETS_MAX_ENTRIES,
            max_file_bytes: MATRIX_SECRETS_MAX_FILE_BYTES,
        }
    }
}

struct WalkState {
    display_dir: String,
    entries: usize,
    max_entries: usize,
    max_file_bytes: usize,
    skipped: MatrixSecretsSkipped,
}

/// Reads a matrix-secrets directory with the default `1 MiB` file and `10,000`
/// entry bounds.
///
/// # Errors
/// Returns [`CliError`] if the path does not exist, is not a directory,
/// exceeds entry bounds, or hits an I/O or non-UTF-8 filename error.
pub(crate) fn read_matrix_secrets(directory: &Path) -> Result<MatrixSecretsTree, CliError> {
    read_matrix_secrets_with_options(directory, MatrixSecretsReadOptions::default())
}

/// Reads a matrix-secrets directory with explicit entry/size bounds.
///
/// # Errors
/// Returns [`CliError`] on invalid root directory, entry-limit overflow, or I/O error.
pub(crate) fn read_matrix_secrets_with_options(
    directory: &Path,
    options: MatrixSecretsReadOptions,
) -> Result<MatrixSecretsTree, CliError> {
    let display_dir = directory.display().to_string();
    let resolved = resolve_root_directory(directory, &display_dir)?;
    let root_name = resolved
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_owned();
    let mut state = WalkState {
        display_dir,
        entries: 0,
        max_entries: options.max_entries,
        max_file_bytes: options.max_file_bytes,
        skipped: MatrixSecretsSkipped::default(),
    };
    let root = read_folder(&mut state, &resolved, root_name, String::new())?;
    Ok(MatrixSecretsTree {
        root,
        skipped: state.skipped,
    })
}

fn resolve_root_directory(directory: &Path, display_dir: &str) -> Result<PathBuf, CliError> {
    let resolved = match fs::canonicalize(directory) {
        Ok(path) => path,
        Err(err)
            if matches!(
                err.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
            ) =>
        {
            return Err(CliError::Runtime(format!(
                "No matrix-secrets folder at {display_dir}."
            )));
        }
        Err(err) => return Err(CliError::Io(err)),
    };
    let meta = fs::metadata(&resolved)?;
    if !meta.is_dir() {
        return Err(CliError::Runtime(format!(
            "{display_dir} is a file; pass the matrix-secrets folder."
        )));
    }
    Ok(resolved)
}

fn read_folder(
    state: &mut WalkState,
    absolute: &Path,
    name: String,
    rel_path: String,
) -> Result<MatrixSecretsFolder, CliError> {
    let mut entry_names = Vec::new();
    for entry_res in fs::read_dir(absolute)? {
        let entry = entry_res?;
        let raw_name = entry.file_name();
        let entry_name = raw_name.into_string().map_err(|_| {
            CliError::Runtime(format!(
                "non-UTF-8 entry name inside {}",
                absolute.display()
            ))
        })?;
        entry_names.push(entry_name);
    }
    entry_names.sort_by(|left, right| compare_canonical_strings(left, right));

    let mut files = Vec::new();
    let mut folders = Vec::new();
    for entry_name in entry_names {
        state.entries = state.entries.saturating_add(1);
        if state.entries > state.max_entries {
            return Err(CliError::Runtime(format!(
                "{} holds more than {} files and folders; is it a matrix-secrets folder?",
                state.display_dir, state.max_entries
            )));
        }
        read_entry(
            state,
            absolute,
            &rel_path,
            entry_name,
            &mut files,
            &mut folders,
        )?;
    }

    Ok(MatrixSecretsFolder {
        name,
        path: rel_path,
        folders,
        files,
    })
}

fn validate_relative_segment(name: &str) -> Result<(), CliError> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.as_bytes().contains(&0)
    {
        return Err(CliError::Runtime(format!(
            "invalid relative path component '{name}'"
        )));
    }
    Ok(())
}

fn read_entry(
    state: &mut WalkState,
    parent_abs: &Path,
    parent_rel: &str,
    name: String,
    files: &mut Vec<MatrixSecretsFile>,
    folders: &mut Vec<MatrixSecretsFolder>,
) -> Result<(), CliError> {
    if name.starts_with('.') {
        state.skipped.hidden = state.skipped.hidden.saturating_add(1);
        return Ok(());
    }
    validate_relative_segment(&name)?;
    let abs_path = parent_abs.join(&name);
    let rel_path = if parent_rel.is_empty() {
        name.clone()
    } else {
        format!("{parent_rel}/{name}")
    };
    let info = fs::symlink_metadata(&abs_path)?;
    let ftype = info.file_type();
    if ftype.is_symlink() {
        state.skipped.links = state.skipped.links.saturating_add(1);
        return Ok(());
    }
    if ftype.is_dir() {
        folders.push(read_folder(state, &abs_path, name, rel_path)?);
        return Ok(());
    }
    if !ftype.is_file() {
        state.skipped.special = state.skipped.special.saturating_add(1);
        return Ok(());
    }
    if info.len() > u64::try_from(state.max_file_bytes).unwrap_or(u64::MAX) {
        state.skipped.too_large = state.skipped.too_large.saturating_add(1);
        return Ok(());
    }
    if let Some(file) = read_secret_file(state, &abs_path, name, rel_path)? {
        files.push(file);
    }
    Ok(())
}

fn read_secret_file(
    state: &mut WalkState,
    absolute: &Path,
    name: String,
    rel_path: String,
) -> Result<Option<MatrixSecretsFile>, CliError> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let mut handle = opts.open(absolute)?;
    let info = handle.metadata()?;
    if !info.is_file() {
        state.skipped.special = state.skipped.special.saturating_add(1);
        return Ok(None);
    }

    let limit = state.max_file_bytes.saturating_add(1);
    let mut bytes = Vec::with_capacity(
        usize::try_from(info.len())
            .unwrap_or(0)
            .min(state.max_file_bytes),
    );
    let mut chunk = [0_u8; 8192];
    while bytes.len() < limit {
        let to_read = (limit - bytes.len()).min(chunk.len());
        let Some(buf) = chunk.get_mut(..to_read) else {
            break;
        };
        match handle.read(buf) {
            Ok(0) => break,
            Ok(n) => {
                if let Some(slice) = buf.get(..n) {
                    bytes.extend_from_slice(slice);
                }
            }
            Err(err) if err.kind() == io::ErrorKind::Interrupted => {}
            Err(err) => return Err(CliError::Io(err)),
        }
    }
    if bytes.len() > state.max_file_bytes {
        state.skipped.too_large = state.skipped.too_large.saturating_add(1);
        return Ok(None);
    }

    let mtime_ms = info
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX));
    let modified_at = format_utc_iso_ms(mtime_ms);
    let content = classify_file_bytes(&name, bytes);
    Ok(Some(MatrixSecretsFile {
        name,
        path: rel_path,
        modified_at,
        content,
    }))
}

fn classify_file_bytes(name: &str, bytes: Vec<u8>) -> MatrixSecretsFileContent {
    if bytes.contains(&0) {
        return MatrixSecretsFileContent::Binary(bytes);
    }
    match String::from_utf8(bytes) {
        Ok(text) if is_env_file_name(name) => MatrixSecretsFileContent::Env(text),
        Ok(text) => MatrixSecretsFileContent::Text(text),
        Err(err) => MatrixSecretsFileContent::Binary(err.into_bytes()),
    }
}
