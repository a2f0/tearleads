//! Sans-I/O sync coordination, pause/resume, attention classification,
//! reconciliation state machines, and deterministic purge replacement IDs.

/// Closed user-facing sync attention categories and refusal codes.
pub mod attention;
/// Catch-up state machine aligned with `CatchUpCoordination.tla`.
pub mod catchup;
mod catchup_phase;
/// HTTP slot admission and the exclusive drain lease.
pub mod http_slots;
/// Sync lane run/request state machines and coordinator pump admission.
pub mod lane;
/// Organization sync pause read and map state machines.
pub mod pauses;
/// Pure state machine for held document-folder placement evidence and backoff.
pub mod placement_evidence;
/// Deterministic HKDF-SHA256 purge replacement identifier derivation.
pub mod purge_ids;
/// Pure fail-closed placement precondition predicates for permanent deletion.
pub mod purge_placement_decisions;
/// Reconciliation catch-up, shared refresh, unacknowledged polling, and owed discovery.
pub mod reconciliation;
/// Outgoing update settlement and re-arm decision guard.
pub mod settlement;
/// How each foreground workflow shares the sync HTTP slots.
pub mod workflow_policy;
