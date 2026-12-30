//! Verified remote purge-proof checking and local terminal checkpoint pinning
//! for online Continuity seeding (`seedPurgedDocument` parity).

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, StoragePort};

use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::ContainerMutationContext;
use crate::sync::purge::{DocumentId, OrganizationId};
use crate::sync::{FetchPurgeClaimContext, fetch_and_commit_claim};

use super::SeedError;

/// Fetches `GET /documents/{document_id}/purge`, verifies it from the document's
/// first state on against `mutation_ctx.signer_public_keys`, and commits the terminal
/// `document_purge_checkpoints` pin in SQLite. `folder` is the projection that the
/// document was to be created with.
///
/// Fails closed if the purge proof is absent, malformed, forged, or signed by
/// an untrusted or non-admin signer.
pub(super) fn verify_and_pin_purged_online_document<S, H, K>(
    storage: &mut S,
    sync_client: &mut SyncHttpClient<'_, H, K>,
    document_id: &str,
    organization_id: &str,
    folder: &Value,
    mutation_ctx: &ContainerMutationContext<'_>,
    now_iso: &str,
) -> Result<(), SeedError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
{
    let claim_ctx = FetchPurgeClaimContext {
        signers: mutation_ctx.signer_public_keys,
        groups: mutation_ctx.group_policies,
        document_id: DocumentId::new(document_id),
        organization_id: OrganizationId::new(organization_id),
        folder,
        verified_head: None,
        app_kind: "documents",
        now_iso,
    };
    let _ = fetch_and_commit_claim(storage, sync_client, &claim_ctx)?;
    Ok(())
}
