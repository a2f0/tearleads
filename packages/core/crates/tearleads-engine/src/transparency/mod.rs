//! Atomic Gate 3 transparency-log enforcement over [`StoragePort`] (`#3771`).
//!
//! Bridges `tearleads-core`'s unified multi-log [`TransparencyProofEnvelope`]
//! verifier with `tearleads-client`'s durable `transparency_log_pins` dual-pin
//! CAS store and `security_incidents` repository inside one SQLite `SAVEPOINT`
//! so key unwrap, decryption, wrapping, mutation publication, and retained
//! cache publication never commit ahead of verified transparency proofs.

mod enforce;
mod incidents;
mod types;

pub use enforce::{
    CapturedPinRows, capture_all_manifest_transparency_pins, capture_expected_transparency_pins,
    capture_expected_transparency_pins_with_rows, capture_transparency_pins_from_snapshot,
    enforce_transparency_proof_and_commit, enforce_transparency_proof_with_commit,
};
pub use types::{
    CapturedTransparencyPins, TransparencyEnforcementContext, TransparencyEnforcementError,
    TransparencyEnforcementOutcome, TransparencyIncidentReport, TransparencyLogScope,
    VerifiedTransparencyEnforcement,
};

#[cfg(test)]
mod transparency_enforce_concurrency_tests;
#[cfg(test)]
mod transparency_enforce_evidence_tests;
#[cfg(test)]
pub(crate) mod transparency_enforce_tests;
