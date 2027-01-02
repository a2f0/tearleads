//! Atomic streaming `.tbu` archive file I/O helpers for [`crate::cmd_backup`].

use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, ErrorKind, Write};
use std::path::{Component, Path, PathBuf};

use tearleads_client::ports::RngPort;
use tearleads_engine::backup::{BackupByteSink, EngineBackupError, ExportLocalBackupStreamResult};
use tearleads_engine::blobs::BlobError;
use tearleads_engine::sync::hex_lower;
use tearleads_host::clock_rng::NativeRng;
use tearleads_host::disk_blobs::FileBlobSource;

use crate::error::CliError;
use crate::io_ctx::format_bytes;

const FILE_SINK_BUFFER_BYTES: usize = 64 * 1024;

/// Where a written archive is, how big it is and what it holds.
pub(crate) fn archive_counts(dest: &Path, exported: &ExportLocalBackupStreamResult) -> String {
    let summary = &exported.manifest.summary;
    format!(
        "{} ({}, {} tables, {} rows, {} blobs)",
        dest.display(),
        format_bytes(exported.bytes_written),
        summary.table_count,
        summary.row_count,
        summary.blob_count,
    )
}

pub(crate) struct FileBackupSink {
    writer: BufWriter<File>,
}

impl FileBackupSink {
    pub(crate) fn new(file: File) -> Self {
        Self {
            writer: BufWriter::with_capacity(FILE_SINK_BUFFER_BYTES, file),
        }
    }

    pub(crate) fn sync_and_close(self) -> Result<(), std::io::Error> {
        let file = self
            .writer
            .into_inner()
            .map_err(std::io::IntoInnerError::into_error)?;
        file.sync_all()
    }
}

impl BackupByteSink for FileBackupSink {
    fn write_chunk(&mut self, bytes: &[u8]) -> Result<(), EngineBackupError> {
        self.writer
            .write_all(bytes)
            .map_err(|e| EngineBackupError::Blob(BlobError::from(e)))
    }
}

/// Removes the private `0600` temporary archive on normal error returns or
/// stack unwind unless [`Self::disarm`] is called after atomic commit.
///
/// Note: abrupt termination (`SIGINT`/`SIGKILL`) skips `Drop` and may leave a
/// private `*.tbu.tmp.<hex>` sibling in the output directory; unrelated `.tmp.`
/// files in arbitrary user directories are intentionally not swept.
pub(crate) struct TempArchiveGuard {
    path: Option<PathBuf>,
}

impl TempArchiveGuard {
    pub(crate) const fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    pub(crate) fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for TempArchiveGuard {
    fn drop(&mut self) {
        if let Some(ref path) = self.path {
            let _ = fs::remove_file(path);
        }
    }
}

fn validate_bare_filename(name: &str) -> Result<(), CliError> {
    let mut components = Path::new(name).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(_)), None) if !name.is_empty() => Ok(()),
        _ => Err(CliError::Runtime(format!(
            "refusing unsafe generated backup filename '{name}'"
        ))),
    }
}

pub(crate) fn open_regular_archive_source(path: &Path) -> Result<FileBlobSource, CliError> {
    let meta = fs::symlink_metadata(path)?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(CliError::Runtime(format!(
            "refusing non-regular backup archive path {}",
            path.display()
        )));
    }
    FileBlobSource::open_regular(path).map_err(|err| {
        if err.kind() == ErrorKind::InvalidInput {
            CliError::Runtime(err.to_string())
        } else {
            CliError::Io(err)
        }
    })
}

pub(crate) fn resolve_backup_destination(
    explicit: Option<&Path>,
    default_name: &str,
    force: bool,
) -> Result<PathBuf, CliError> {
    validate_bare_filename(default_name)?;
    let dest = match explicit {
        None => PathBuf::from(default_name),
        Some(path) => match fs::symlink_metadata(path) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(CliError::Runtime(format!(
                    "refusing to write backup over non-regular path {}",
                    path.display()
                )));
            }
            Ok(meta) if meta.is_dir() => path.join(default_name),
            Ok(_) => path.to_path_buf(),
            Err(err) if err.kind() == ErrorKind::NotFound => path.to_path_buf(),
            Err(err) => return Err(CliError::Io(err)),
        },
    };

    match fs::symlink_metadata(&dest) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(CliError::Runtime(format!(
                    "refusing to write backup over non-regular path {}",
                    dest.display()
                )));
            }
            if !force {
                return Err(CliError::Runtime(format!(
                    "{} already exists; pass --force to overwrite",
                    dest.display()
                )));
            }
        }
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(err) => return Err(CliError::Io(err)),
    }

    let parent = dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let parent_meta = fs::metadata(parent)?;
    if !parent_meta.is_dir() {
        return Err(CliError::Runtime(format!(
            "backup output directory {} is not a directory",
            parent.display()
        )));
    }
    Ok(dest)
}

fn create_private_new_file(path: &Path) -> Result<File, std::io::Error> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        opts.mode(0o600);
    }
    opts.open(path)
}

pub(crate) fn create_private_temp_file(dest: &Path) -> Result<(PathBuf, File), CliError> {
    let parent = dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let mut rand = [0_u8; 12];
    let mut rng = NativeRng;
    rng.fill_bytes(&mut rand).map_err(CliError::runtime)?;
    let file_name = dest
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| CliError::Runtime("invalid backup destination filename".to_owned()))?;
    let temp = parent.join(format!("{file_name}.tmp.{}", hex_lower(&rand)));
    let file = create_private_new_file(&temp)?;
    Ok((temp, file))
}

fn open_temp_readonly_nofollow(path: &Path) -> Result<File, std::io::Error> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = opts.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(std::io::Error::new(
            ErrorKind::InvalidInput,
            "temporary backup file is not a regular file",
        ));
    }
    Ok(file)
}

pub(crate) fn commit_temp_archive(temp: &Path, dest: &Path, force: bool) -> Result<(), CliError> {
    let commit_res: Result<(), std::io::Error> = if force {
        fs::rename(temp, dest)
    } else {
        // Prefer atomic non-clobbering hard link; fall back to streaming into
        // an atomic create_new file on filesystems without hard-link support
        // (e.g. FAT32/exFAT/SMB).
        match fs::hard_link(temp, dest) {
            Ok(()) => {
                let _ = fs::remove_file(temp);
                Ok(())
            }
            Err(err)
                if matches!(
                    err.kind(),
                    ErrorKind::Unsupported | ErrorKind::PermissionDenied
                ) =>
            {
                (|| -> Result<(), std::io::Error> {
                    let mut src_file = open_temp_readonly_nofollow(temp)?;
                    let mut dest_file = create_private_new_file(dest)?;
                    let copy_res = std::io::copy(&mut src_file, &mut dest_file)
                        .and_then(|_| dest_file.sync_all());
                    if let Err(copy_err) = copy_res {
                        drop(dest_file);
                        let _ = fs::remove_file(dest);
                        return Err(copy_err);
                    }
                    let _ = fs::remove_file(temp);
                    Ok(())
                })()
            }
            Err(err) => Err(err),
        }
    };

    if let Err(err) = commit_res {
        if err.kind() == ErrorKind::AlreadyExists {
            return Err(CliError::Runtime(format!(
                "{} already exists; pass --force to overwrite",
                dest.display()
            )));
        }
        return Err(CliError::Io(err));
    }

    let parent = dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    if let Ok(dir) = File::open(parent) {
        let _ = dir.sync_all();
    }
    Ok(())
}
