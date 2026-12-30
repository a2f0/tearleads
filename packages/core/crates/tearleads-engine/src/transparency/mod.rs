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
mod extract_documents;
mod extract_principals;
mod incidents;
mod route;
mod types;
mod wire;
mod wire_followup;
mod wire_verify;

pub use enforce::{
    CapturedPinRows, capture_all_manifest_transparency_pins,
    capture_all_manifest_transparency_pins_dyn, capture_expected_transparency_pins,
    capture_expected_transparency_pins_dyn, capture_expected_transparency_pins_with_rows,
    capture_transparency_pins_from_snapshot, enforce_transparency_proof_and_commit,
    enforce_transparency_proof_dyn, enforce_transparency_proof_with_commit,
};
pub use extract::{ExtractedObligation, extract_transparency_obligation};
pub use route::{
    TransparencyRouteKind, build_consistency_proof_path, build_inclusion_proof_path,
    classify_transparency_route, extract_pathname, percent_encode_log_id,
};
pub(crate) use types::with_storage_dyn;
pub use types::{
    CapturedTransparencyPins, TransparencyEnforcementContext, TransparencyEnforcementError,
    TransparencyEnforcementOutcome, TransparencyIncidentReport, TransparencyLogScope,
    VerifiedTransparencyCoordsCache, VerifiedTransparencyEnforcement,
};
pub use wire::{
    KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER, TransparencyInFlight, WireVerifyMeta, WireVerifyStep,
    prepare_transparency_request_dyn, start_transparency_response_verify_dyn,
};
pub use wire_followup::TransparencyFollowupMachine;

#[cfg(test)]
mod transparency_enforce_concurrency_tests;
#[cfg(test)]
mod transparency_enforce_evidence_tests;
#[cfg(test)]
pub(crate) mod transparency_enforce_tests;
#[cfg(test)]
mod transparency_wire_followup_tests;
#[cfg(test)]
mod transparency_wire_matrix_tests;
#[cfg(test)]
mod transparency_wire_routes_tests;
#[cfg(test)]
mod transparency_wire_tests;
