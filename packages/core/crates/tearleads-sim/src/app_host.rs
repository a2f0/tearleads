//! Host of one app device's engine: an encrypted SQLite file, an in-memory
//! blob store, the simulated clock, and seeded randomness.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};

use tearleads_client::ports::{
    ClockPort, PortError, RngPort, SqlQuery, SqlQueryResult, StoragePort,
};
use tearleads_engine::blobs::BlobError;
use tearleads_engine_wasm::EngineHostCallbacks;
use tearleads_sqlite::NativeSqliteConnection;

use crate::error::SimError;
use crate::rng::{SimClock, SimRng};

/// Blob files of one install. They outlive the engine, like the app's do.
pub(crate) type AppBlobs = Arc<Mutex<BTreeMap<String, Vec<u8>>>>;

pub(crate) struct AppHost {
    db: Mutex<NativeSqliteConnection>,
    blobs: AppBlobs,
    clock: SimClock,
    rng: Mutex<SimRng>,
}

fn unavailable<T>(what: &'static str) -> impl FnOnce(T) -> PortError {
    move |_| PortError::Unavailable(format!("{what} lock poisoned"))
}

impl AppHost {
    pub(crate) fn open(
        path: &Path,
        key: &[u8; 32],
        blobs: AppBlobs,
        clock: SimClock,
        rng: SimRng,
    ) -> Result<Self, SimError> {
        let path = path
            .to_str()
            .ok_or_else(|| SimError::Internal("database path is not UTF-8".to_owned()))?;
        Ok(Self {
            db: Mutex::new(NativeSqliteConnection::open_persistent(path, key)?),
            blobs,
            clock,
            rng: Mutex::new(rng),
        })
    }

    /// The open database, for work the app does outside the engine's RPCs.
    pub(crate) fn database(&mut self) -> Result<&mut NativeSqliteConnection, SimError> {
        Ok(self.db.get_mut().map_err(unavailable("database"))?)
    }

    fn blob_files(&self) -> Result<MutexGuard<'_, BTreeMap<String, Vec<u8>>>, BlobError> {
        self.blobs
            .lock()
            .map_err(|_| BlobError::Io("blob lock poisoned".to_owned()))
    }
}

impl EngineHostCallbacks for AppHost {
    // Unreachable: every `*_direct` method is overridden, so the engine builds
    // no frame for these. An empty answer decodes to an I/O error.
    fn sql_exec(&self, _request: &[u8]) -> Vec<u8> {
        Vec::new()
    }

    fn blob_op(&self, _request: &[u8]) -> Vec<u8> {
        Vec::new()
    }

    fn now_ms(&self) -> u64 {
        self.clock.now_ms()
    }

    fn fill_random(&self, dst: &mut [u8]) -> Result<(), PortError> {
        self.rng
            .lock()
            .map_err(unavailable("random"))?
            .fill_bytes(dst)
    }

    fn locks_per_statement(&self) -> bool {
        true
    }

    fn exec_sql_direct(&self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        self.db.lock().map_err(unavailable("database"))?.exec(query)
    }

    fn read_blob_direct(&self, storage_key: &str) -> Result<Option<Vec<u8>>, BlobError> {
        Ok(self.blob_files()?.get(storage_key).cloned())
    }

    fn write_blob_direct(&self, storage_key: &str, bytes: &[u8]) -> Result<(), BlobError> {
        self.blob_files()?
            .insert(storage_key.to_owned(), bytes.to_vec());
        Ok(())
    }

    fn delete_blob_direct(&self, storage_key: &str) -> Result<(), BlobError> {
        self.blob_files()?.remove(storage_key);
        Ok(())
    }
}
