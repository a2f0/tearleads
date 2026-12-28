//! Thin `wasm32-wasip1` ABI and binary host frame codec wrapper around
//! `tearleads-runtime` for the co-located browser Dedicated Worker
//! (`engine-worker.js`).

/// Non-`wasm32` fuzzing and property-test facade over `sql_codec` / `sql_codec_host`.
#[cfg(all(not(target_arch = "wasm32"), feature = "test-support"))]
pub mod fuzz_codec;
mod host_frame;
mod sql_codec;
#[cfg(any(test, all(not(target_arch = "wasm32"), feature = "test-support")))]
mod sql_codec_host;
mod wasm_abi;

#[cfg(test)]
mod tests_sql_codec;
#[cfg(test)]
mod tests_sql_codec_vectors;

// Reference `log` / `tracing` on `wasm32` only so Cargo strips release-mode
// `loro-internal` diagnostic callsites (`release_max_level_off`) in the WASM
// bundle without affecting native or CLI release diagnostics or tripping
// `unused_crate_dependencies`.
#[cfg(target_arch = "wasm32")]
const _: log::LevelFilter = log::STATIC_MAX_LEVEL;
#[cfg(target_arch = "wasm32")]
const _: tracing::level_filters::LevelFilter = tracing::level_filters::STATIC_MAX_LEVEL;

#[cfg(target_arch = "wasm32")]
pub use wasm_abi::{
    tearleads_engine_alloc, tearleads_engine_free, tearleads_engine_proto_call,
    tearleads_engine_result_len, tearleads_engine_version_len, tearleads_engine_version_ptr,
};
