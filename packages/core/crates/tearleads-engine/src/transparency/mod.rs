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

#[cfg(test)]
pub(crate) use enforce::{
    capture_all_manifest_transparency_pins, enforce_transparency_proof_and_commit,
};
pub(crate) use enforce::{
    capture_expected_transparency_pins, capture_expected_transparency_pins_with_rows,
    capture_transparency_pins_from_snapshot, enforce_transparency_proof_with_commit,
};
#[cfg(test)]
pub(crate) use types::TransparencyIncidentReport;
pub(crate) use types::{
    CapturedTransparencyPins, TransparencyEnforcementContext, TransparencyEnforcementError,
    TransparencyEnforcementOutcome, TransparencyLogScope, VerifiedTransparencyEnforcement,
};

#[cfg(test)]
mod transparency_enforce_concurrency_tests;
#[cfg(test)]
mod transparency_enforce_evidence_tests;
#[cfg(test)]
pub(crate) mod transparency_enforce_tests;
