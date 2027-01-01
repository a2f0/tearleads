//! C ABI native shared library (`cdylib` / `rlib`) exposing Tearleads native
//! Rust engines (`tearleads-sqlite`, `tearleads-ffi` RPC dispatch,
//! `NativeBulkCrypto`, and native OS keychain storage) to non-`wasm32` hosts
//! such as the Bun CLI.

#[cfg(all(test, not(target_arch = "wasm32")))]
mod abi_contract_tests;
#[cfg(not(target_arch = "wasm32"))]
mod buffer;
#[cfg(not(target_arch = "wasm32"))]
mod core_abi;
#[cfg(not(target_arch = "wasm32"))]
mod engine_abi;
#[cfg(not(target_arch = "wasm32"))]
mod engine_blobs;
#[cfg(not(target_arch = "wasm32"))]
mod engine_entry;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod engine_tests;
#[cfg(not(target_arch = "wasm32"))]
mod keychain_abi;
#[cfg(all(not(target_arch = "wasm32"), any(target_os = "windows", test)))]
mod keychain_windows;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod refusal_tests;
#[cfg(not(target_arch = "wasm32"))]
mod sqlite_abi;
#[cfg(not(target_arch = "wasm32"))]
mod sync;
#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests;
#[cfg(all(test, not(target_arch = "wasm32")))]
use tungstenite as _;
#[cfg(all(test, not(target_arch = "wasm32")))]
use ureq as _;

#[cfg(not(target_arch = "wasm32"))]
pub use core_abi::{
    tearleads_native_aead_open, tearleads_native_aead_seal, tearleads_native_backup_chunk_open,
    tearleads_native_backup_chunk_seal, tearleads_native_core_version,
    tearleads_native_dispatch_rpc,
};
#[cfg(not(target_arch = "wasm32"))]
pub use engine_abi::{
    tearleads_native_engine_close, tearleads_native_engine_open_memory,
    tearleads_native_engine_open_persistent, tearleads_native_engine_proto_call,
};
#[cfg(not(target_arch = "wasm32"))]
pub use keychain_abi::{
    tearleads_native_keychain_delete, tearleads_native_keychain_get, tearleads_native_keychain_set,
};
#[cfg(not(target_arch = "wasm32"))]
pub use sqlite_abi::{
    tearleads_native_sqlite_close, tearleads_native_sqlite_exec,
    tearleads_native_sqlite_open_memory, tearleads_native_sqlite_open_persistent,
};
#[cfg(not(target_arch = "wasm32"))]
pub use sync::abi::{
    tearleads_native_engine_cancel_background_sync, tearleads_native_engine_enable_native_sync,
    tearleads_native_engine_poll_events, tearleads_native_engine_run_background_sync,
};
#[cfg(all(not(target_arch = "wasm32"), feature = "test-support"))]
pub use sync::parsers as sync_parsers;

include!(concat!(env!("OUT_DIR"), "/native_abi_contract.rs"));

/// Returns the C ABI version implemented by this shared library.
#[cfg(not(target_arch = "wasm32"))]
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn tearleads_native_abi_version() -> u32 {
    NATIVE_ABI_VERSION
}

/// Zeroizes and releases a heap buffer returned by a `tearleads_native_*` symbol.
///
/// # Safety
/// `(ptr_addr, len)` must either be `(0, 0)` or a pair produced by a
/// `tearleads_native_*` function that has not yet been freed.
#[cfg(not(target_arch = "wasm32"))]
#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn tearleads_native_free(ptr_addr: u64, len: u64) {
    // SAFETY: Delegates to `buffer::free_output_buffer` under the caller's contract.
    unsafe {
        buffer::free_output_buffer(ptr_addr, len);
    }
}
