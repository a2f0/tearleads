//! Offline `.tlproof` v1 bundle verification (Loro replay + strict `PeerClaim`
//! authentication + earliest-span attribution + witnessed STH timestamp bounds)
//! and online `.tlproof` export (`#4643` Phase 5).

mod export;
mod export_bundle;
mod export_http;
mod export_leaves;
mod report;
mod verify;

#[cfg(test)]
mod test_fixture;
#[cfg(test)]
mod test_fixture_updates;
#[cfg(test)]
mod tests;

pub use export::{
    ExportDocumentProvenanceParams, ExportProvenanceBundleParams, ExportProvenanceBundleStepMachine,
};
pub use report::{
    ProvenanceContributorSummary, VerifiedProvenanceBundleReport, VerifiedProvenanceUpdateReport,
    verify_provenance_report_to_json,
};
pub use verify::verify_provenance_bundle_offline;
