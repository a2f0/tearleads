//! Property, fuzz, and Kani bounded model-checking harnesses for `@tearleads/core`.
//!
//! Kani proof predicates and `#[cfg(kani)] #[kani::proof]` harnesses live in
//! the library target (`kani_proofs*`) depending strictly on the pure Sans-I/O
//! crates (`tearleads-core`, `tearleads-client`, `tearleads-viewmodels`) so
//! `cargo kani -p tearleads-fuzz` verifies cleanly without building `bolero`,
//! `loro`, or native SQLite C bindings.
//!
//! Bolero property/fuzz harnesses and deterministic seed-corpus replay tests
//! live under `#[cfg(test)]` modules so `[workspace.lints.rust]`'s
//! `unused_crate_dependencies` check passes cleanly in one test compilation
//! unit. Every `#[test]` has at most one `bolero::check!()` call so every
//! target can run directly under `cargo bolero test --engine libfuzzer`.

/// Direct Kani proof predicates and harnesses for trust-kernel framing,
/// canonical ordering, date math, and catch-up guards.
pub mod kani_proofs;
/// Direct Kani proof predicates and harnesses for `.tbu` v19 backup table
/// classification (`SECURITY_ANCHOR_TABLE_NAMES`, `DEVICE_LOCAL_TABLE_NAMES`,
/// and `KEPT_BY_A_RESTORE`).
pub mod kani_proofs_backup_tables;
/// Direct Kani proof predicates and harnesses for pure SQLite/backup checkpoint
/// transition helpers (`access_manifest`, `principal_policy`, `document_purge`).
pub mod kani_proofs_checkpoint_decisions;
/// Direct Kani proof predicates and harnesses for `tearleads-core` local
/// access-manifest checkpoint chain verification.
pub mod kani_proofs_checkpoints;
/// Direct Kani proof predicates and harnesses for HTTP slot admission and the
/// exclusive drain lease.
pub mod kani_proofs_http_slots;
/// Direct Kani proof predicates and harnesses for global and organization-scoped
/// identity pin provenance, supersession, and equivocation rules.
pub mod kani_proofs_identity_pins;
/// Direct Kani proof predicates and harnesses for held placement evidence
/// transitions and fail-closed permanent-deletion placement preconditions.
pub mod kani_proofs_placements;
/// Direct Kani proof predicates and harnesses for Sans-I/O sync state machines
/// (settlement and reconciliation).
pub mod kani_proofs_sync;
/// Direct Kani proof predicates and harnesses for sync lane run/request
/// scheduling and fail-closed organization sync pause reads.
pub mod kani_proofs_sync_lanes;
/// Direct Kani proof predicates and harnesses for transparency verifiers and
/// hex digest wire normalization (`tearleads-core::transparency`).
pub mod kani_proofs_transparency;

#[cfg(test)]
mod attachments;
#[cfg(test)]
mod backup;
#[cfg(test)]
mod canonical;
#[cfg(test)]
mod client_and_viewmodels;
#[cfg(test)]
mod crypto;
#[cfg(test)]
mod engine;
#[cfg(test)]
mod keying;
#[cfg(test)]
mod lean_backup_vectors;
#[cfg(test)]
mod lean_http_slot_vectors;
#[cfg(test)]
mod lean_sync_vectors;
#[cfg(test)]
mod native_sync_abi;
#[cfg(test)]
mod phase4_intents;
#[cfg(test)]
mod repos;
#[cfg(test)]
mod rpc_dispatch;
#[cfg(test)]
mod schema;
#[cfg(test)]
mod seeds;
#[cfg(test)]
mod seeds_registry;
#[cfg(test)]
mod sql_codec;
#[cfg(test)]
mod storage_session;
#[cfg(test)]
mod transparency;
