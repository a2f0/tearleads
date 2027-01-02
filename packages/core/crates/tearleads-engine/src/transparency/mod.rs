//! Atomic Gate 3 transparency-log enforcement over [`StoragePort`] (`#3771`).
//!
//! Bridges `tearleads-core`'s unified multi-log [`TransparencyProofEnvelope`]
//! verifier with `tearleads-client`'s durable `transparency_log_pins` dual-pin
//! CAS store and `security_incidents` repository inside one SQLite `SAVEPOINT`
//! so key unwrap, decryption, wrapping, mutation publication, and retained
//! cache publication never commit ahead of verified transparency proofs.

mod enforce;
mod extract;
mod extract_containers;
mod extract_content_heads;
mod extract_documents;
mod extract_fields;
mod extract_principals;
mod extract_provisioning;
mod incidents;
mod route;
mod types;
mod wire;
mod wire_followup;
mod wire_verify;

pub use enforce::{capture_all_manifest_transparency_pins, enforce_transparency_proof_and_commit};
pub(crate) use enforce::{
    capture_expected_transparency_pins, capture_expected_transparency_pins_with_rows,
    capture_transparency_pins_from_snapshot, enforce_transparency_proof_with_commit,
};
pub use extract::{ExtractedObligation, extract_transparency_obligation};
pub use incidents::{MonitorSecurityViolation, record_monitor_security_violation};
pub(crate) use route::extract_pathname;
#[cfg(test)]
pub(crate) use route::percent_encode_log_id;
pub use route::{TransparencyRouteKind, classify_transparency_route};
#[cfg(test)]
pub(crate) use types::TransparencyIncidentReport;
pub(crate) use types::{
    CapturedTransparencyPins, TransparencyEnforcementError, TransparencyEnforcementOutcome,
    TransparencyLogScope, with_storage_dyn,
};
pub use types::{
    TransparencyEnforcementContext, VerifiedTransparencyCoordsCache,
    VerifiedTransparencyEnforcement,
};
pub use wire::{
    KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER, TransparencyInFlight, WireVerifyMeta, WireVerifyStep,
    prepare_transparency_request_dyn, start_transparency_response_verify_dyn,
};
pub use wire_followup::TransparencyFollowupMachine;

#[cfg(test)]
mod extract_tests;
#[cfg(test)]
mod transparency_enforce_concurrency_tests;
#[cfg(test)]
mod transparency_enforce_evidence_tests;
#[cfg(test)]
pub(crate) mod transparency_enforce_tests;
#[cfg(test)]
mod transparency_wire_bridge_tests;
#[cfg(test)]
mod transparency_wire_followup_tests;
#[cfg(test)]
mod transparency_wire_matrix_tests;
#[cfg(test)]
mod transparency_wire_routes_tests;
#[cfg(test)]
mod transparency_wire_tests;
