//! Settling a document that the server reported as gone during a purge run.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_core::canonical::StringSet;

use crate::sync::SyncError;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::doc::step_doc_purge::RecoverDocumentPurgeStep;
use crate::sync::steps::policy::step_projection_checkpoints::record_keying_security_incident;
use crate::sync::steps::step_http::run_step_machine_blocking;
use crate::sync::transport::http::SyncHttpClient;

/// Settles a document that the server says is gone. That answer is unsigned, so
/// only a verified purge proof counts: it removes the local copy, or moves one
/// with unsent changes to Recovery. Returns whether there was such a proof.
/// Without one, the copy stays, and a proof that was refused is recorded as the
/// document's own sync records it.
#[allow(clippy::too_many_arguments)]
pub(in crate::sync) fn settle_document_reported_gone<S, H, K, C, R>(
    exec: &mut DefaultSyncLaneExecutor,
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: &C,
    rng: &mut R,
    held: &mut HeldProjectionCitations,
    local_id: &str,
    document_id: &str,
    now_iso: &str,
) -> Result<bool, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut step = RecoverDocumentPurgeStep::new(
        "documents".to_owned(),
        local_id.to_owned(),
        document_id.to_owned(),
    );
    let mut warmed_users = StringSet::new();
    match run_step_machine_blocking(
        exec,
        storage,
        client,
        crypto,
        rng,
        held,
        now_iso,
        |deps, incoming| step.step(deps, incoming, &mut warmed_users),
    ) {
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
            record_keying_security_incident(
                storage,
                Some(client.api_origin()),
                "document.sync",
                "document",
                Some(document_id),
                None,
                err,
                now_iso,
            );
            Ok(false)
        }
        Err(err) => Err(err),
    }
}
