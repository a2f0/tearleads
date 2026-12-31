//! The signed proofs that folders were deleted.
//!
//! The server sends one instead of a folder that is gone. It has the form of a folder
//! without its keys, so whoever signed it and the groups on its path are read and
//! verified as for a folder that is still there. Only the event is added to that, and
//! what follows from it is another: accepting a proof moves no checkpoint, neither of
//! the deleted folder nor of one above it.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;
use tearleads_client::repos::container_attribution::record_container_verified_attribution;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::deletion_parse::VerifiedFolderDeletionRef;
pub(in crate::sync) use super::deletion_parse::decode_deletion;
use super::deletion_standing::{
    DeletionStandingPorts, DeletionStandingTarget, signer_is_still_admin,
};
use crate::sync::SyncError;
use crate::sync::deletions::purge_parse::parse_verified_deletion_proof;
use crate::sync::executor::DefaultSyncLaneExecutor;
use crate::sync::http::SyncHttpClient;
use crate::sync::mutations::projection_signers::Signatures;
use crate::sync::mutations::{ContainerMutationContext, GroupPrincipalPolicyRef};
use crate::sync::proj::projections_citations::{DecodedContainerProjectionItem, UsedHeldCitations};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::provenance::access_records::record_verified_signature_folders;
use crate::sync::step_http::run_step_machine_blocking;
use crate::sync::step_projection_checkpoints::{
    lineage::manifest_descends_from_checkpoint, map_checkpoint_err,
};
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::transport::remote_reset::run_sync_savepoint;

/// A folder that the server says was deleted.
#[derive(Debug, Clone)]
pub(in crate::sync) struct DeletedFolder {
    pub(in crate::sync) id: String,
    /// The organization that the folder has to be in. The one that a proof names shows
    /// nothing: whoever runs the server can found one and use the ID of any folder there.
    pub(in crate::sync) organization_id: String,
}

/// Without a proof, that a folder was deleted is only the server's word.
pub(crate) fn missing_deletion_proof(container_id: &str) -> SyncError {
    SyncError::Protocol(format!(
        "the server says that folder {container_id} was deleted, but does not show who deleted it"
    ))
}

/// The proof in the answer for `container_id` alone.
///
/// # Errors
/// Returns the server's refusal if it does not say that the folder is gone, or
/// [`SyncError::Protocol`] if it serves the folder or does not show who deleted it.
pub(in crate::sync) fn extract_deletion(
    results: Vec<DecodedContainerProjectionItem>,
    container_id: &str,
) -> Result<Value, SyncError> {
    match results.into_iter().next() {
        Some(DecodedContainerProjectionItem::Projection { .. }) => Err(SyncError::Protocol(
            format!("the server said that folder {container_id} was deleted, and now serves it"),
        )),
        Some(DecodedContainerProjectionItem::Failure { failure, .. })
            if !failure.says_deleted() =>
        {
            Err(failure.into())
        }
        Some(DecodedContainerProjectionItem::Failure {
            deletion: Some(proof),
            ..
        }) => Ok(proof),
        _ => Err(missing_deletion_proof(container_id)),
    }
}

/// The groups of an organization, each in the state that its current directory names.
#[derive(Debug, Clone, Copy)]
pub struct GroupsNow<'a> {
    /// The groups by their ID.
    pub policies: &'a StringMap<GroupPrincipalPolicyRef>,
    /// The ID of the Members group, which everybody in the organization is in.
    pub members_id: &'a str,
}

/// The folders whose deletion one change of a group has seen proven.
#[derive(Debug, Default)]
pub struct ProvenDeletions {
    folders: StringSet,
    /// Those whose grant the group can give up: as far as this device can tell, whoever
    /// deleted them is still an admin there.
    pub without_grant: StringSet,
}

impl ProvenDeletions {
    /// Whether the folder `id` is proven to be gone.
    #[must_use]
    pub fn has(&self, id: &str) -> bool {
        self.folders.contains(id)
    }
}

/// I/O ports and citation cache required by [`FolderDeletions::prove`].
pub struct FolderDeletionProvePorts<
    'a,
    'c,
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
> {
    /// Local SQLite storage port.
    pub storage: &'a mut S,
    /// Authenticated sync HTTP client.
    pub client: &'a mut SyncHttpClient<'c, H, K>,
    /// Bulk AEAD/hash crypto port.
    pub crypto: &'a C,
    /// CSPRNG port.
    pub rng: &'a mut R,
    /// Verified held projection citation cache.
    pub held: &'a mut HeldProjectionCitations,
}

impl<
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
> std::fmt::Debug for FolderDeletionProvePorts<'_, '_, S, H, K, C, R>
{
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FolderDeletionProvePorts")
            .finish_non_exhaustive()
    }
}

/// The proofs that came with an answer. Nothing has verified them.
#[derive(Debug, Default)]
pub struct FolderDeletions {
    /// Each with the ID of its folder.
    proofs: Vec<(String, Value)>,
    used_citations: UsedHeldCitations,
}

impl FolderDeletions {
    /// The `proofs` of an answer that rests on `used_citations`.
    #[must_use]
    pub const fn new(proofs: Vec<(String, Value)>, used_citations: UsedHeldCitations) -> Self {
        Self {
            proofs,
            used_citations,
        }
    }

    /// Verifies each proof, unless its folder is in `proven`, and adds the folder there.
    /// The folders have to be in the organization that the author of `ctx` changes. Reads
    /// whoever this device does not know yet.
    ///
    /// Without `groups_now`, no grant is to be dropped: that takes a new group key.
    ///
    /// # Errors
    /// Returns [`SyncError::Keying`] if a proof is not valid or contradicts what this
    /// device has verified, which is recorded as a security incident, or another
    /// [`SyncError`] if something cannot be read.
    pub fn prove<S, H, K, C, R>(
        self,
        ports: &mut FolderDeletionProvePorts<'_, '_, S, H, K, C, R>,
        ctx: &ContainerMutationContext<'_>,
        groups_now: Option<GroupsNow<'_>>,
        proven: &mut ProvenDeletions,
    ) -> Result<(), SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        R: RngPort + ?Sized,
    {
        let Self {
            mut proofs,
            used_citations,
        } = self;
        proofs.retain(|(id, _)| !proven.has(id));
        if proofs.is_empty() {
            return Ok(());
        }
        let mut exec = executor_of(ctx, ports.client.transparency_manifest());
        let mut warmed_users = StringSet::new();
        for (id, proof) in proofs {
            let folder = DeletedFolder {
                id: id.clone(),
                organization_id: ctx.author.organization_id.clone(),
            };
            let mut step = FetchVerifiedProjectionStep::deletion(
                folder.clone(),
                proof,
                used_citations.clone(),
            );
            // What was just stored for the folder before does not excuse an older proof.
            step.rollback.judge_from(exec.trust_commit_epoch(), false);
            let mut lane_ports = crate::sync::transport::lane_ports::SyncLanePorts::new(
                ports.storage,
                ports.client,
                ports.crypto,
                ports.rng,
                ports.held,
            );
            let proof =
                run_step_machine_blocking(&mut exec, &mut lane_ports, ctx.now_iso, |d, i| {
                    step.step(d, i, &mut warmed_users)
                })?;
            if let Some(groups_now) = groups_now {
                let parsed_proof = parse_verified_deletion_proof(&proof)?;
                let mut standing_ports = DeletionStandingPorts {
                    exec: &mut exec,
                    storage: ports.storage,
                    client: ports.client,
                    crypto: ports.crypto,
                    rng: ports.rng,
                    held: ports.held,
                };
                let target = DeletionStandingTarget {
                    folder: &folder,
                    proof: &parsed_proof,
                    groups_now,
                    now_iso: ctx.now_iso,
                };
                if signer_is_still_admin(&mut standing_ports, &target)? {
                    let _ = proven.without_grant.insert(id.clone());
                }
            }
            let _ = proven.folders.insert(id);
        }
        Ok(())
    }
}

/// Knows whom `ctx` knows. Whoever a proof needs besides them is stored, and stays in no
/// other executor.
fn executor_of(
    ctx: &ContainerMutationContext<'_>,
    transparency_manifest: Option<&tearleads_core::transparency::TransparencyTrustManifest>,
) -> DefaultSyncLaneExecutor {
    let (author, keys) = (ctx.author.clone(), ctx.caller_keys.clone());
    let mut exec = DefaultSyncLaneExecutor::new(author, keys, "", 0);
    exec.set_transparency_manifest(transparency_manifest.cloned());
    exec.signer_public_keys.extend(
        ctx.signer_public_keys
            .iter()
            .map(|(id, key)| (id.clone(), key.clone())),
    );
    if let Some(histories) = ctx.user_chain_histories {
        exec.trusted_chain_histories = histories.clone();
    }
    exec.group_policies = ctx.group_policies.clone();
    exec
}

/// Holds a verified `parsed` deletion to the organization of `folder` and to what this device
/// has verified of the folders on its path without advancing checkpoints, and persists verified
/// folder and `container.delete` provenance in one savepoint.
///
/// A folder above the deleted one may have changed since. That shows neither that the
/// proof is false nor that its signer still had access.
///
/// # Errors
/// Returns [`SyncError::Keying`] if the path is in another organization, or if this device
/// has verified a later state of the deleted folder than the one it was deleted in, or
/// another history of a folder on the path.
pub(in crate::sync) fn compare_deletion<S: StoragePort + ?Sized>(
    storage: &mut S,
    folder: &DeletedFolder,
    parsed: VerifiedFolderDeletionRef<'_>,
    only_folders: Option<&Signatures>,
) -> Result<(), SyncError> {
    let mut links: Option<StringMap<(Option<String>, i64)>> = None;
    let path_len = parsed.path_len();
    for index in 0..path_len {
        let Some(entry) = parsed.path_entry(index) else {
            break;
        };
        let ident = entry?;
        if ident.organization_id.as_str() != folder.organization_id {
            return Err(refusal(
                KeyingVerificationCode::ObjectMismatch,
                "the folder was deleted in another organization",
            ));
        }
        let known = get_access_manifest_checkpoint(
            storage,
            "container",
            ident.organization_id.as_str(),
            ident.object_id,
        );
        let Some(known) = known.map_err(map_checkpoint_err)? else {
            continue;
        };
        if ident.epoch < known.epoch {
            if index + 1 == path_len {
                return Err(refusal(
                    KeyingVerificationCode::Rollback,
                    "this device has verified a later state of the folder",
                ));
            }
        } else {
            let links = links.get_or_insert_with(|| parsed.collect_links());
            if !manifest_descends_from_checkpoint(ident.manifest_hash.as_str(), &known, links) {
                return Err(refusal(
                    KeyingVerificationCode::Equivocation,
                    "this device has verified another state of a folder on its path",
                ));
            }
        }
    }
    run_sync_savepoint(storage, "proj_del_prov", |tx| {
        record_verified_signature_folders(tx, only_folders)?;
        if let Some(rec) = parsed.delete_event(folder) {
            record_container_verified_attribution(tx, std::slice::from_ref(&rec))?;
        }
        Ok(())
    })
}

/// Not the refusal of a document's proof: the user is told something else about that one.
pub(super) fn refusal(code: KeyingVerificationCode, what: &str) -> SyncError {
    let message = format!("refused the server's proof that a folder was deleted: {what}");
    SyncError::Keying(KeyingRefusal::verification(code, message))
}

#[cfg(test)]
#[path = "deletion_tests.rs"]
mod tests;
