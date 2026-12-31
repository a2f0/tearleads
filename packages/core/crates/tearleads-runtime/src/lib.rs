//! Target-neutral stateful Rust client runtime over `tearleads-engine`,
//! `tearleads-client`, and `tearleads-core` (SQLite migrations, Loro CRDT
//! editing, document projections, FTS5 search, backups, `ViewModel` slices, and
//! `WasmSyncRuntime`). Compiled with `unsafe_code = "forbid"` and shared by
//! `tearleads-engine-wasm` (`wasm32-wasip1`), `tearleads-native`, `tearleads-sim`,
//! and `tearleads-fuzz`.

mod auth;
mod backup;
mod blobs;
mod containers;
mod documents;
mod org;
mod queries;
mod remote;
mod sync;
mod transparency;

mod cmd_errors;
/// Coarse domain command dispatcher (`#[cfg(test)]` legacy JSON harness + shared schema helper).
mod commands;
mod commands_bootstrap;
mod commands_params;
mod commands_slices;
mod db_characteristics;
/// Pure-Rust `EngineHostCallbacks` trait and `StoragePort`/`BlobStorePort` adapters.
mod host_bridge;
mod host_dispatch;
/// Stateful binary Protobuf RPC dispatcher (`tearleads.engine.*`).
mod proto_dispatch;
mod proto_slices;
mod proto_system;
mod read_transaction;
/// Per-instance session state (installed blob key + persistent sync runtime).
mod session_state;
mod slice_dirty;
#[cfg(test)]
mod test_host;
#[cfg(test)]
mod test_host_mutations;
#[cfg(test)]
mod test_host_proto;
#[cfg(test)]
mod test_host_sync;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_proto_dispatch;
#[cfg(test)]
mod tests_proto_slices;
#[cfg(test)]
mod tests_read_transaction;
#[cfg(test)]
mod tests_security;
#[cfg(test)]
mod tests_slices;
#[cfg(test)]
mod tests_storage_full;
#[cfg(test)]
mod tests_workflows;

pub use host_bridge::EngineHostCallbacks;
pub use proto_dispatch::{
    ENGINE_METHOD_PREFIX, dispatch_engine_proto_owned_with_state, dispatch_engine_proto_with_state,
    dispatch_engine_proto_with_static_host,
};
pub use session_state::WasmEngineState;
pub use sync::recovery::sync_loro_lifetime::clear_own_loro_windows_on_clean_close;
