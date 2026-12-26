//! Thread-safe registry and per-handle state wrapper (`NativeEngineEntry`)
//! shared by `engine_abi.rs` and the native sync driver modules.

use std::collections::BTreeMap;
use std::sync::atomic::AtomicU64;
use std::sync::{Arc, Mutex, OnceLock};

use tearleads_engine_wasm::{WasmEngineState, dispatch_engine_proto_with_state};

use crate::engine_abi::NativeEngineHost;
use crate::sync::events::PushEventQueue;
use crate::sync::handle_mode::HandleSyncState;

pub(crate) struct NativeEngineInstance {
    pub(crate) host: NativeEngineHost,
    pub(crate) state: WasmEngineState,
}

impl NativeEngineInstance {
    pub(crate) fn dispatch_raw(&mut self, request_bytes: &[u8]) -> Vec<u8> {
        let Self { host, state } = self;
        dispatch_engine_proto_with_state(host, state, request_bytes)
    }
}

pub(crate) struct NativeEngineEntry {
    pub(crate) instance: Mutex<Option<NativeEngineInstance>>,
    pub(crate) sync_state: Arc<HandleSyncState>,
    pub(crate) events: Arc<PushEventQueue>,
    pub(crate) http_completed_count: AtomicU64,
    /// Monotonic counter incremented under `instance` lock whenever an external
    /// `proto_call` changes sync online/session state (`SyncSetOnline`,
    /// `SyncInit`, `SyncLogout`, `ClearSession`), so a temporary background
    /// `wakeIfOffline` drain never clobbers a concurrent foreground resume.
    pub(crate) external_online_epoch: AtomicU64,
}

impl NativeEngineEntry {
    fn new(instance: NativeEngineInstance) -> Self {
        Self {
            instance: Mutex::new(Some(instance)),
            sync_state: Arc::new(HandleSyncState::new()),
            events: Arc::new(PushEventQueue::new_closed()),
            http_completed_count: AtomicU64::new(0),
            external_online_epoch: AtomicU64::new(0),
        }
    }
}

struct EngineTable {
    next_id: u64,
    handles: BTreeMap<u64, Arc<NativeEngineEntry>>,
}

impl EngineTable {
    const fn new() -> Self {
        Self {
            next_id: 1,
            handles: BTreeMap::new(),
        }
    }

    fn insert(&mut self, inst: NativeEngineInstance) -> u64 {
        let id = self.next_id;
        self.next_id = self.next_id.saturating_add(1);
        self.handles
            .insert(id, Arc::new(NativeEngineEntry::new(inst)));
        id
    }

    fn get(&self, handle: u64) -> Option<Arc<NativeEngineEntry>> {
        self.handles.get(&handle).cloned()
    }

    fn remove(&mut self, handle: u64) -> Option<Arc<NativeEngineEntry>> {
        self.handles.remove(&handle)
    }
}

static ENGINES: OnceLock<Mutex<EngineTable>> = OnceLock::new();

fn table() -> &'static Mutex<EngineTable> {
    ENGINES.get_or_init(|| Mutex::new(EngineTable::new()))
}

pub(crate) fn register_engine(inst: NativeEngineInstance) -> Result<u64, String> {
    let mut guard = table()
        .lock()
        .map_err(|_| "Native engine registry lock poisoned.".to_owned())?;
    Ok(guard.insert(inst))
}

pub(crate) fn lookup_engine(handle: u64) -> Result<Arc<NativeEngineEntry>, String> {
    let guard = table()
        .lock()
        .map_err(|_| "Native engine registry lock poisoned.".to_owned())?;
    guard
        .get(handle)
        .ok_or_else(|| "Native engine handle is closed or invalid.".to_owned())
}

pub(crate) fn remove_engine(handle: u64) -> Result<Option<Arc<NativeEngineEntry>>, String> {
    let mut guard = table()
        .lock()
        .map_err(|_| "Native engine registry lock poisoned.".to_owned())?;
    Ok(guard.remove(handle))
}
