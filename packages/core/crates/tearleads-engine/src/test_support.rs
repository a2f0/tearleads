#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use tearleads_client::ports::{ClockPort, PortError, RngPort};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_sqlite::NativeSqliteConnection;

pub(crate) struct FixedClock(pub(crate) u64);

impl ClockPort for FixedClock {
    fn now_ms(&self) -> u64 {
        self.0
    }
}

pub(crate) struct TestRng(pub(crate) u8);

impl RngPort for TestRng {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), PortError> {
        for slot in dest.iter_mut() {
            self.0 = self.0.wrapping_add(29);
            *slot = self.0;
        }
        Ok(())
    }
}

pub(crate) fn open_chacha_db(
    dir: &TempTestDir,
    name: &str,
    key_byte: u8,
) -> NativeSqliteConnection {
    let path = dir.path().join(name);
    let key = [key_byte; 32];
    let mut conn = NativeSqliteConnection::open_persistent(path.to_str().unwrap(), &key).unwrap();
    ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();
    conn
}

static TEMP_DIR_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Self-cleaning temporary test directory removed automatically on [`Drop`],
/// even if a test panics.
pub(crate) struct TempTestDir(PathBuf);

impl TempTestDir {
    pub(crate) fn new(prefix: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        let seq = TEMP_DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "tearleads-engine-{prefix}-{}-{nanos}-{seq}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    pub(crate) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempTestDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
