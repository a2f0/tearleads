//! Low-level OS filesystem and process primitives for [`crate::store_lock`].

use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::Path;
use std::time::SystemTime;

use crate::error::HostError;

pub(crate) fn reject_if_symlink(path: &Path) -> Result<(), HostError> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.file_type().is_symlink() => Err(HostError::InvalidInput(format!(
            "refusing symbolic link at lock path {}",
            path.display()
        ))),
        Ok(_) => Ok(()),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
        Err(err) => Err(HostError::Io(err)),
    }
}

pub(crate) fn create_exclusive_private(path: &Path, bytes: &[u8]) -> Result<bool, HostError> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    match opts.open(path) {
        Ok(mut file) => {
            file.write_all(bytes)?;
            file.sync_all()?;
            Ok(true)
        }
        Err(err) if err.kind() == ErrorKind::AlreadyExists => Ok(false),
        Err(err) => Err(HostError::Io(err)),
    }
}

pub(crate) fn read_regular_file_with_mtime(
    path: &Path,
) -> Result<Option<(String, SystemTime)>, HostError> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(HostError::Io(err)),
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(HostError::InvalidInput(format!(
            "lock path {} is not a regular file",
            path.display()
        )));
    }
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let mut file = match opts.open(path) {
        Ok(f) => f,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(HostError::Io(err)),
    };
    let opened_meta = file.metadata()?;
    let modified = opened_meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
    let mut text = String::new();
    file.read_to_string(&mut text)?;
    Ok(Some((text, modified)))
}

pub(crate) fn renew_mtime(lock_file: &Path) {
    let mut opts = OpenOptions::new();
    opts.write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    if let Ok(file) = opts.open(lock_file) {
        let _ = file.set_modified(SystemTime::now());
    }
}

#[cfg(unix)]
pub(crate) fn local_hostname() -> String {
    let uname = rustix::system::uname();
    let name = uname.nodename().to_string_lossy().trim().to_owned();
    if !name.is_empty() {
        return name;
    }
    format!("host-pid-{}", std::process::id())
}

#[cfg(not(unix))]
pub(crate) fn local_hostname() -> String {
    if let Ok(h) = std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME"))
        && !h.trim().is_empty()
    {
        return h.trim().to_owned();
    }
    format!("host-pid-{}", std::process::id())
}

#[cfg(unix)]
pub(crate) fn is_process_alive(pid: u32) -> bool {
    let Ok(raw_pid) = i32::try_from(pid) else {
        return true;
    };
    let Some(target) = rustix::process::Pid::from_raw(raw_pid) else {
        return false;
    };
    !matches!(
        rustix::process::test_kill_process(target),
        Err(rustix::io::Errno::SRCH)
    )
}

#[cfg(not(unix))]
pub(crate) fn is_process_alive(_pid: u32) -> bool {
    true
}
