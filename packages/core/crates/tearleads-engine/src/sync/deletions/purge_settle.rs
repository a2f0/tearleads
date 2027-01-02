//! Settling a document that the server reported as gone during a purge run.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_core::canonical::StringSet;

use crate::sync::SyncError;
use crate::sync::deletions::purge_types::PurgeGoneDocument;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::doc::step_doc_purge::RecoverDocumentPurgeStep;
use crate::sync::steps::policy::step_projection_checkpoints::{
    KeyingIncidentSubject, record_keying_security_incident,
};
use crate::sync::steps::step_http::run_step_machine_blocking;
use crate::sync::transport::http::SyncHttpClient;
use crate::sync::transport::lane_ports::SyncLanePorts;

/// Settles a document that the server says is gone. That answer is unsigned, so
/// only a verified purge proof counts: it removes the local copy, or moves one
/// with unsent changes to Recovery. Returns whether there was such a proof.
/// Without one, the copy stays, and a proof that was refused is recorded as the
/// document's own sync records it.
pub(in crate::sync) fn settle_document_reported_gone<S, H, K, C, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    target: PurgeGoneDocument<'_>,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let document_id = target.document_id.as_str();
    let mut step = RecoverDocumentPurgeStep::new(
        "documents".to_owned(),
        target.local_id.to_owned(),
        document_id.to_owned(),
    );
    let mut warmed_users = StringSet::new();
    let mut lane_ports = SyncLanePorts::new(storage, client, crypto, rng, held);
    match run_step_machine_blocking(exec, &mut lane_ports, target.now_iso, |deps, incoming| {
        step.step(deps, incoming, &mut warmed_users)
    }) {
        Ok(_) => Ok(true),
        Err(ref err)
            if err.is_http_status(404)
                || matches!(
                    err,
                    SyncError::MissingPurgeProof
                        | SyncError::Keying(_)
                        | SyncError::Crypto(_)
                        | SyncError::Protocol(_)
                        | SyncError::TransparencyProofRefused(_)
                        | SyncError::TransparencySecurityViolation(_)
                        | SyncError::Repo(
                            RepoError::RollbackDetected(_) | RepoError::EquivocationDetected(_),
                        )
                ) =>
        {
            let subject = KeyingIncidentSubject {
                trust_domain: Some(client.api_origin()),
                operation: "document.sync",
                object_kind: "document",
                object_id: Some(document_id),
                organization_id: None,
            };
            record_keying_security_incident(storage, &subject, err, target.now_iso);
            Ok(false)
        }
        Err(err) => Err(err),
    }
}
