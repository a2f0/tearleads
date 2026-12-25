//! Thread-safe registry and per-handle state wrapper (`NativeEngineEntry`)
//! shared by `engine_abi.rs` and the native sync driver modules.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, OnceLock};

use tearleads_engine_wasm::{WasmEngineState, dispatch_engine_proto_with_state};

use crate::engine_abi::NativeEngineHost;
use crate::sync::background::BackgroundSyncControl;
use crate::sync::events::PushEventQueue;
use crate::sync::runtime::NativeSyncDriver;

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
    pub(crate) instance: Mutex<NativeEngineInstance>,
    driver: Mutex<Option<Arc<NativeSyncDriver>>>,
    pub(crate) events: Arc<PushEventQueue>,
    pub(crate) bg_sync: Arc<BackgroundSyncControl>,
}

impl NativeEngineEntry {
    fn new(instance: NativeEngineInstance) -> Self {
        Self {
            instance: Mutex::new(instance),
            driver: Mutex::new(None),
            events: Arc::new(PushEventQueue::new()),
            bg_sync: Arc::new(BackgroundSyncControl::new()),
        }
    }

    pub(crate) fn active_driver(&self) -> Option<Arc<NativeSyncDriver>> {
        self.driver.lock().ok().and_then(|g| g.clone())
    }

    pub(crate) fn has_active_driver(&self) -> bool {
        self.driver.lock().is_ok_and(|g| g.is_some())
    }

    pub(crate) fn take_driver(&self) -> Result<Option<Arc<NativeSyncDriver>>, String> {
        self.driver
            .lock()
            .map(|mut g| g.take())
            .map_err(|_| "Native sync driver lock poisoned.".to_owned())
    }

    pub(crate) fn install_driver(
        &self,
        driver: Arc<NativeSyncDriver>,
    ) -> Result<(), (String, Arc<NativeSyncDriver>)> {
        let Ok(mut guard) = self.driver.lock() else {
            return Err(("Native sync driver lock poisoned.".to_owned(), driver));
        };
        *guard = Some(driver);
        Ok(())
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
