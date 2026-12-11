//! Safe bounded file reader and non-overwriting `0600` `.kdbx` writer
//! (`keepassFile.ts` and `restoreKeepass.ts::readLocalFile` parity).

use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::Path;

use crate::error::CliError;

/// Reads a local `.kdbx` database or key file up to `max_bytes` cleanly.
///
/// # Errors
/// Returns [`CliError`] if the file is missing, is a directory, exceeds
/// `max_bytes`, or fails to read.
pub(crate) fn read_local_keepass_file(
    path: &Path,
    label: &str,
    max_bytes: usize,
) -> Result<Vec<u8>, CliError> {
    let display = path.display().to_string();
    let meta = match fs::metadata(path) {
        Ok(m) => m,
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            return Err(CliError::Runtime(format!("No {label} at {display}.")));
        }
        Err(err) => return Err(CliError::Io(err)),
    };
    if !meta.is_file() {
        return Err(CliError::Runtime(format!(
            "The {label} at {display} is not a regular file."
        )));
    }
    if meta.len() > u64::try_from(max_bytes).unwrap_or(u64::MAX) {
        return Err(CliError::Runtime(format!(
            "The {label} at {display} is too large."
        )));
    }
    let file = fs::File::open(path)?;
    let cap = u64::try_from(max_bytes).unwrap_or(u64::MAX);
    let mut bytes = Vec::with_capacity(usize::try_from(meta.len()).unwrap_or(0).min(max_bytes));
    let _ = file.take(cap.saturating_add(1)).read_to_end(&mut bytes)?;
    if bytes.len() > max_bytes {
        return Err(CliError::Runtime(format!(
            "The {label} at {display} is too large."
        )));
    }
    Ok(bytes)
}

fn already_exists_error(file: &Path) -> CliError {
    CliError::Runtime(format!(
        "{} already exists; export to a new file, so nothing is overwritten.",
        file.display()
    ))
}

/// Pre-checks that `file` does not exist (not even as a broken symlink) and
/// that its parent directory exists, without creating anything.
///
/// # Errors
/// Returns [`CliError`] if `file` already exists or its parent directory is missing.
pub(crate) fn check_keepass_target(file: &Path) -> Result<(), CliError> {
    match fs::symlink_metadata(file) {
        Ok(_) => return Err(already_exists_error(file)),
        Err(err)
            if matches!(
                err.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
            ) => {}
        Err(err) => return Err(CliError::Io(err)),
    }
    let parent = file.parent().unwrap_or_else(|| Path::new("."));
    let parent_is_dir = match fs::metadata(parent) {
        Ok(meta) => meta.is_dir(),
        Err(err)
            if matches!(
                err.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
            ) =>
        {
            false
        }
        Err(err) => return Err(CliError::Io(err)),
    };
    if !parent_is_dir {
        let name = file.file_name().and_then(|s| s.to_str()).unwrap_or("file");
        return Err(CliError::Runtime(format!(
            "No folder at {} to write {name} into.",
            parent.display()
        )));
    }
    Ok(())
}

/// Writes `bytes` to a brand-new private (`0600`) `.kdbx` file using
/// `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW`, fsyncing before close and
/// deleting any partial file on write error.
///
/// # Errors
/// Returns [`CliError`] if the file already exists or writing/syncing fails.
pub(crate) fn write_keepass_file(file: &Path, bytes: &[u8]) -> Result<(), CliError> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let mut handle = match opts.open(file) {
        Ok(f) => f,
        Err(err) if is_exists_or_loop(&err) => return Err(already_exists_error(file)),
        Err(err) => return Err(CliError::Io(err)),
    };
    let write_res = handle.write_all(bytes).and_then(|()| handle.sync_all());
    drop(handle);
    if let Err(err) = write_res {
        let _ = fs::remove_file(file);
        return Err(CliError::Io(err));
    }
    Ok(())
}

fn is_exists_or_loop(err: &io::Error) -> bool {
    if err.kind() == io::ErrorKind::AlreadyExists {
        return true;
    }
    #[cfg(unix)]
    {
        err.raw_os_error() == Some(libc::ELOOP)
    }
    #[cfg(not(unix))]
    {
        false
    }
}
