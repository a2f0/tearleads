/// Top-level imperative sync engine coordinator (`SyncEngine`).
pub mod coordinator;
pub(in crate::sync) mod coordinator_exec;
/// Deterministic lane scheduler enforcing `SyncLaneConcurrency.tla`.
pub mod coordinator_lanes;
pub(in crate::sync) mod coordinator_lanes_batch;
pub(in crate::sync) mod coordinator_step;
pub(in crate::sync) mod coordinator_types;
/// Structured sync error taxonomy.
pub mod error;
/// Looks into deletion records that contradict what this device verified.
pub mod false_deletions;
pub(in crate::sync) mod fields_parse;
pub(in crate::sync) mod hex_digest;
/// Typed HTTP transport with Bearer auth, API version tracking, and `202` prep retry.
pub mod http;
/// When a preparation-pending answer is asked for again.
pub mod http_preparation;
pub(in crate::sync) mod http_session;
pub(in crate::sync) mod lane_ports;
pub(crate) mod manifest_epoch;
pub(in crate::sync) mod origin;
pub(in crate::sync) mod primitives;
/// Realtime `/events` WebSocket controller enforcing `ContainerInterest.tla` and `RestartProbeConvergence.tla`.
pub mod realtime;
pub(in crate::sync) mod realtime_hints;
pub(in crate::sync) mod realtime_interest;
/// Atomic local SQLite remote-sync reset and purged personal-org replacement rebind.
pub mod remote_reset;
pub(in crate::sync) mod remote_reset_clear;
pub(in crate::sync) mod remote_reset_plans;
pub(in crate::sync) mod remote_reset_remap;
pub(in crate::sync) mod remote_reset_scope;
pub mod signed_reads;
#[cfg(test)]
pub(in crate::sync) mod unused_files_tests;
/// Resumable verified reads shared by blocking and step-driven hosts.
pub mod verified_read;
pub(in crate::sync) mod writer_key_map;
/// Realtime `/events` WebSocket ticket resolution and control/invalidation codec.
pub mod ws_codec;
pub(in crate::sync) mod ws_codec_parse;
