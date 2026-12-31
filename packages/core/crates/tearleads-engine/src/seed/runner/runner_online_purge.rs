//! Verified remote purge-proof checking and local terminal checkpoint pinning
//! for online Continuity seeding (`seedPurgedDocument` parity).

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};

use crate::sync::http::SyncHttpClient;
use crate::sync::ids::{DocumentId, OrganizationId};
use crate::sync::mutations::ContainerMutationContext;
use crate::sync::{FetchPurgeClaimContext, WriterKeyMap, fetch_and_commit_claim_warming};

use super::SeedError;

/// Target metadata for [`verify_and_pin_purged_online_document`].
pub(super) struct PurgedSeedDocTarget<'a> {
    pub(super) document_id: &'a str,
    pub(super) organization_id: &'a str,
    pub(super) folder: &'a Value,
    pub(super) now_iso: &'a str,
}

/// Fetches `GET /documents/{document_id}/purge`, warms any missing pinned-user
/// device signers named by the proof into `warmed_signers`, verifies it from
/// the document's first state on, and commits the terminal
/// `document_purge_checkpoints` pin in SQLite. `target.folder` is the
/// projection that the document was to be created with.
///
/// Fails closed if the purge proof is absent, malformed, forged, or signed by
/// an untrusted, unpinned, or non-admin signer.
pub(super) fn verify_and_pin_purged_online_document<S, H, K>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    target: &PurgedSeedDocTarget<'_>,
    mutation_ctx: &ContainerMutationContext<'_>,
    warmed_signers: &mut Option<WriterKeyMap>,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let claim_ctx = FetchPurgeClaimContext {
        signers: mutation_ctx.signer_public_keys,
        groups: mutation_ctx.group_policies,
        document_id: DocumentId::new(target.document_id),
        organization_id: OrganizationId::new(target.organization_id),
        folder: target.folder,
        verified_head: None,
        app_kind: "documents",
        now_iso: target.now_iso,
    };
    let _ = fetch_and_commit_claim_warming(storage, sync_client, &claim_ctx, warmed_signers)?;
    Ok(())
}
