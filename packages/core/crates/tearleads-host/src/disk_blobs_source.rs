//! Safe POSIX/cross-platform file-backed [`BlobByteSource`] implementations:
//! - [`FileBlobSource`]: fd-pinned positional reader for single files (e.g. `.tbu` archives).
//! - [`DiskBlobSource`]: descriptor-free identity-verified reader for multi-blob stores.

use std::fmt;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::ErrorKind;
#[cfg(not(unix))]
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
#[cfg(not(unix))]
use std::sync::Mutex;

use tearleads_engine::blobs::{BlobByteSource, BlobError};

#[cfg(unix)]
#[derive(Debug, Clone, PartialEq, Eq)]
struct FileIdentity {
    dev: u64,
    ino: u64,
    size: u64,
    mtime: i64,
    mtime_nsec: i64,
    ctime: i64,
    ctime_nsec: i64,
}

#[cfg(unix)]
impl FileIdentity {
    fn from_metadata(meta: &Metadata) -> Self {
        use std::os::unix::fs::MetadataExt as _;
        Self {
            dev: meta.dev(),
            ino: meta.ino(),
            size: meta.len(),
            mtime: meta.mtime(),
            mtime_nsec: meta.mtime_nsec(),
            ctime: meta.ctime(),
            ctime_nsec: meta.ctime_nsec(),
        }
    }
}

#[cfg(not(unix))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct FileIdentity {
    size: u64,
    modified: Option<std::time::SystemTime>,
}

#[cfg(not(unix))]
impl FileIdentity {
    fn from_metadata(meta: &Metadata) -> Self {
        Self {
            size: meta.len(),
            modified: meta.modified().ok(),
        }
    }
}

pub(crate) fn open_regular_readonly_nofollow(path: &Path) -> Result<File, std::io::Error> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(not(unix))]
    {
        let meta = fs::symlink_metadata(path)?;
        if meta.file_type().is_symlink() {
            return Err(std::io::Error::new(
                ErrorKind::PermissionDenied,
                "refusing symbolic link path",
            ));
        }
    }
    opts.open(path)
}

fn check_range(byte_length: u64, offset: u64, len: usize) -> Result<(), BlobError> {
    let len_u64 = u64::try_from(len)
        .map_err(|_| BlobError::InvalidInput("Blob read length exceeds u64.".to_owned()))?;
    let end = offset
        .checked_add(len_u64)
        .ok_or_else(|| BlobError::InvalidInput("Blob read range overflow.".to_owned()))?;
    if end > byte_length {
        return Err(BlobError::InvalidInput(
            "Blob read range exceeds source length.".to_owned(),
        ));
    }
    Ok(())
}

#[cfg(unix)]
fn read_exact_at_file(file: &File, offset: u64, len: usize) -> Result<Vec<u8>, BlobError> {
    use std::os::unix::fs::FileExt as _;

    let mut buf = vec![0_u8; len];
    let mut filled = 0_usize;
    while filled < len {
        let pos = offset
            .checked_add(u64::try_from(filled).unwrap_or(u64::MAX))
            .ok_or_else(|| BlobError::InvalidInput("Blob read offset overflow.".to_owned()))?;
        let Some(dst) = buf.get_mut(filled..) else {
            return Err(BlobError::Io(
                "Internal read buffer bounds error.".to_owned(),
            ));
        };
        match file.read_at(dst, pos) {
            Ok(0) => {
                return Err(BlobError::Io(
                    "Unexpected end of file while reading blob source.".to_owned(),
                ));
            }
            Ok(n) => filled += n,
            Err(err) if err.kind() == ErrorKind::Interrupted => {}
            Err(err) => return Err(BlobError::Io(err.to_string())),
        }
    }
    Ok(buf)
}

#[cfg(not(unix))]
fn read_exact_seek_file(file: &mut File, offset: u64, len: usize) -> Result<Vec<u8>, BlobError> {
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| BlobError::Io(e.to_string()))?;
    let mut buf = vec![0_u8; len];
    file.read_exact(&mut buf)
        .map_err(|e| BlobError::Io(e.to_string()))?;
    Ok(buf)
}

/// Positional random-access [`BlobByteSource`] backed by an open regular OS
/// [`File`] handle (opened with `O_NOFOLLOW | O_NONBLOCK` on Unix and verified
/// via `fstat`).
pub struct FileBlobSource {
    #[cfg(unix)]
    file: File,
    #[cfg(not(unix))]
    file: Mutex<File>,
    byte_length: u64,
}

impl fmt::Debug for FileBlobSource {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FileBlobSource")
            .field("byte_length", &self.byte_length)
            .finish_non_exhaustive()
    }
}

impl FileBlobSource {
    /// Opens a regular file at `path` for read-only positional streaming,
    /// refusing symbolic links, directories, FIFOs, and special files.
    ///
    /// # Errors
    /// Returns [`std::io::Error`] if `path` does not exist, is a symlink or
    /// non-regular file, or cannot be opened.
    pub fn open_regular(path: &Path) -> Result<Self, std::io::Error> {
        let pre_meta = fs::symlink_metadata(path)?;
        if pre_meta.file_type().is_symlink() || !pre_meta.is_file() {
            return Err(std::io::Error::new(
                ErrorKind::InvalidInput,
                format!("refusing non-regular file path {}", path.display()),
            ));
        }
        let file = open_regular_readonly_nofollow(path)?;
        Self::from_regular_file(file)
    }

    /// Wraps an already-opened [`File`] after verifying via `fstat` that the
    /// descriptor refers to a regular file.
    ///
    /// # Errors
    /// Returns [`std::io::Error`] if `fstat` fails or the handle is not a
    /// regular file.
    pub fn from_regular_file(file: File) -> Result<Self, std::io::Error> {
        let meta = file.metadata()?;
        if !meta.is_file() {
            return Err(std::io::Error::new(
                ErrorKind::InvalidInput,
                "file handle is not a regular file",
            ));
        }
        let byte_length = meta.len();
        #[cfg(unix)]
        {
            Ok(Self { file, byte_length })
        }
        #[cfg(not(unix))]
        {
            Ok(Self {
                file: Mutex::new(file),
                byte_length,
            })
        }
    }
}

impl BlobByteSource for FileBlobSource {
    fn byte_length(&self) -> u64 {
        self.byte_length
    }

    fn read_range(&self, offset: u64, len: usize) -> Result<Vec<u8>, BlobError> {
        check_range(self.byte_length, offset, len)?;
        if len == 0 {
            return Ok(Vec::new());
        }
        #[cfg(unix)]
        {
            read_exact_at_file(&self.file, offset, len)
        }
        #[cfg(not(unix))]
        {
            let mut file = self
                .file
                .lock()
                .map_err(|_| BlobError::Io("File blob source lock poisoned.".to_owned()))?;
            read_exact_seek_file(&mut file, offset, len)
        }
    }
}

/// Descriptor-free [`BlobByteSource`] for [`crate::disk_blobs::DiskBlobStore`].
///
/// Captures file length and OS inode/timestamp identity on open and closes the
/// descriptor immediately so exporting thousands of blobs never exhausts the
/// process file-descriptor limit; each range read re-opens with
/// `O_NOFOLLOW | O_NONBLOCK` and verifies identity stability.
#[derive(Debug, Clone)]
pub(crate) struct DiskBlobSource {
    path: PathBuf,
    byte_length: u64,
    identity: FileIdentity,
}

impl DiskBlobSource {
    pub(crate) fn open(path: PathBuf) -> Result<Option<Self>, BlobError> {
        let pre_meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(BlobError::Io(err.to_string())),
        };
        if pre_meta.file_type().is_symlink() || !pre_meta.is_file() {
            return Err(BlobError::Io(format!(
                "refusing to read non-regular blob path {}",
                path.display()
            )));
        }
        let file = match open_regular_readonly_nofollow(&path) {
            Ok(f) => f,
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(BlobError::Io(err.to_string())),
        };
        let opened_meta = file.metadata().map_err(|e| BlobError::Io(e.to_string()))?;
        if !opened_meta.is_file() {
            return Err(BlobError::Io(
                "blob handle is not a regular file".to_owned(),
            ));
        }
        let byte_length = opened_meta.len();
        let identity = FileIdentity::from_metadata(&opened_meta);
        Ok(Some(Self {
            path,
            byte_length,
            identity,
        }))
    }
}

impl BlobByteSource for DiskBlobSource {
    fn byte_length(&self) -> u64 {
        self.byte_length
    }

    fn read_range(&self, offset: u64, len: usize) -> Result<Vec<u8>, BlobError> {
        check_range(self.byte_length, offset, len)?;
        let file =
            open_regular_readonly_nofollow(&self.path).map_err(|e| BlobError::Io(e.to_string()))?;
        let meta = file.metadata().map_err(|e| BlobError::Io(e.to_string()))?;
        if !meta.is_file() {
            return Err(BlobError::Io(
                "blob handle is not a regular file".to_owned(),
            ));
        }
        if FileIdentity::from_metadata(&meta) != self.identity {
            return Err(BlobError::Io(
                "stored blob changed while it was being read".to_owned(),
            ));
        }
        if len == 0 {
            return Ok(Vec::new());
        }
        #[cfg(unix)]
        {
            read_exact_at_file(&file, offset, len)
        }
        #[cfg(not(unix))]
        {
            let mut file = file;
            read_exact_seek_file(&mut file, offset, len)
        }
    }
}
