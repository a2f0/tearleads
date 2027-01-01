//! Offline `.tlproof` v1 bundle verification (Loro replay + strict `PeerClaim`
//! authentication + earliest-span attribution + witnessed STH timestamp bounds)
//! and online `.tlproof` export (`#4643` Phase 5).

mod export;
mod export_bundle;
mod export_http;
mod export_leaves;
mod export_policy;
mod report;
mod verify;

#[cfg(test)]
mod export_test_fixture;
#[cfg(test)]
mod export_tests;
#[cfg(test)]
mod test_fixture;
#[cfg(test)]
mod test_fixture_updates;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod transparency_test_fixture;
#[cfg(test)]
mod witness_bound_tests;

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};

use crate::sync::SyncError;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::http::SyncHttpClient;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::step_http::run_step_machine_blocking;

pub use export::{ExportProvenanceBundleParams, ExportProvenanceBundleStepMachine};
pub use report::{
    ProvenanceContributorSummary, VerifiedProvenanceBundleReport, VerifiedProvenanceUpdateReport,
    verify_provenance_report_to_json,
};
pub use verify::verify_provenance_bundle_offline;

/// Parameters for [`DefaultSyncLaneExecutor::export_document_provenance`].
#[derive(Debug, Clone, Copy)]
pub struct ExportDocumentProvenanceParams<'a> {
    /// Remote server document identifier.
    pub document_id: &'a str,
    /// Optional explicit pinned [`tearleads_core::transparency::TransparencyTrustManifest`] JSON override.
    pub trust_manifest_json: Option<&'a str>,
    /// Current UTC ISO-8601 timestamp.
    pub now_iso: &'a str,
}

impl DefaultSyncLaneExecutor {
    /// Exports and self-verifies a strict-witnessed `.tlproof` v1 provenance
    /// bundle for `params.document_id`.
    ///
    /// # Errors
    /// Returns [`SyncError`] on HTTP, protocol, cryptographic, witnessing, or
    /// self-verification failure.
    pub fn export_document_provenance<S, H, C, K, R>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        rng: &mut R,
        held_citations: &mut HeldProjectionCitations,
        params: ExportDocumentProvenanceParams<'_>,
    ) -> Result<Value, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
    {
        let mut machine = ExportProvenanceBundleStepMachine::new(ExportProvenanceBundleParams {
            document_id: params.document_id.to_owned(),
            trust_manifest_json: params.trust_manifest_json.map(ToOwned::to_owned),
        });
        let mut ports = crate::sync::mutations::SyncLanePorts::new(
            storage,
            client,
            crypto,
            rng,
            held_citations,
        );
        run_step_machine_blocking(self, &mut ports, params.now_iso, |deps, incoming| {
            machine.step(deps, incoming)
        })
    }
}
