//! Compares a purge proof with what this device has verified about the document.
//!
//! Whoever runs the server can call any document gone and prove it with a person,
//! a folder and an organization of its own making. Every signature in such a proof
//! is valid. So a proof counts only if it follows from what this device holds: the
//! organization of the document, its last verified head, and its folder's path,
//! which [`crate::sync::deletions::purge_path`] compares.
//!
//! A proof that contradicts one of these is refused and recorded. One that this
//! device cannot connect with them may be honest, so the copy just stays, as if
//! the server had sent no proof.

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use crate::sync::SyncError;
use crate::sync::documents::document_stale_heal_support::req_field;
use crate::sync::steps::policy::step_projection_checkpoints::collect_manifest_links;
use crate::sync::trust::served_organization::{FalseRecord, hold_to_known_organization};

/// The operation of an incident about a proof that contradicts this device.
pub(in crate::sync) const DELETION_REFUSED: &str = "document.deletion";

/// Starts the message of every such refusal.
const CONTRADICTED: &str = "refused the server's proof of a deletion: ";

/// How the head that a proof deletes stands to the one this device has verified.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::sync) enum PurgeStanding {
    /// It is the same.
    VerifiedHead,
    /// It is a later one, which the signed changes have to lead to: from this one, or
    /// from the document's first state if this device has verified none.
    ChangedSince(Option<String>),
}

/// What a caller has verified of a proof, beyond the checkpoints of this device.
#[derive(Debug, Default)]
pub(in crate::sync) struct PurgeGrounds {
    /// Where the signed changes start that lead to the head which the proof deletes.
    pub(in crate::sync) head: Option<PurgeStanding>,
    /// The proof's history, which every new folder state was verified with.
    pub(in crate::sync) history: Option<Value>,
    /// `{ path }` as this device has read it now, under which the signer may still
    /// delete. Needed if this device had verified a later state than the proof names.
    pub(in crate::sync) current_path: Option<Value>,
}

impl PurgeGrounds {
    /// The verified states of the document that this device had missed. Each names the one
    /// before it.
    pub(in crate::sync) fn links_of_document(&self) -> StringMap<(Option<String>, i64)> {
        let mut links = StringMap::new();
        if let Some(history) = &self.history {
            let earlier = history.get("documentManifestHistory");
            let earlier = earlier.and_then(Value::as_array);
            collect_manifest_links(earlier.map_or(&[], Vec::as_slice), &mut links);
            let last = history.get("documentManifest");
            collect_manifest_links(last.map_or(&[], std::slice::from_ref), &mut links);
        }
        links
    }
}

/// Compares the document of `proof` with what this device has verified of it.
///
/// Returns also the records of this device that the proof shows to be false, for
/// the savepoint that commits it.
///
/// # Errors
/// Returns [`SyncError::Keying`] if the proof contradicts this device, or another
/// [`SyncError`] if it is malformed or storage fails.
pub(in crate::sync) fn compare_with_verified<S: StoragePort + ?Sized>(
    storage: &mut S,
    proof: &Value,
    authorizing_path: &[Value],
    document_id: &str,
) -> Result<(String, PurgeStanding, Vec<FalseRecord>), SyncError> {
    let head = proof
        .get("documentManifest")
        .ok_or_else(|| SyncError::protocol("purge proof missing documentManifest"))?;
    let (id, organization_id, hash, epoch) = identity_of(head, "documentId")?;
    if id != document_id {
        return Err(contradiction(
            KeyingVerificationCode::ObjectMismatch,
            "it is about another document",
        ));
    }
    let served = crate::json_obj! {
        "documentManifest": head,
        "authorizingContainerPaths": crate::json_arr![crate::json_obj! { "path": authorizing_path }],
    };
    let false_records =
        hold_to_known_organization(storage, &served).map_err(refused_as_contradiction)?;
    let pin = get_access_manifest_checkpoint(storage, "document", organization_id, document_id)?;
    let Some(pin) = pin else {
        return Ok((
            organization_id.to_owned(),
            PurgeStanding::ChangedSince(None),
            false_records,
        ));
    };
    if epoch < pin.epoch {
        return Err(contradiction(
            KeyingVerificationCode::Rollback,
            "this device has verified a later state of the document",
        ));
    }
    // No honest server has two states of one epoch, so this needs no signature.
    let predecessors = proof.get("documentManifestPredecessors");
    for bundle in predecessors.and_then(Value::as_array).into_iter().flatten() {
        let (_, _, hash, epoch) = identity_of(bundle, "documentId")?;
        refuse_fork(epoch == pin.epoch && hash != pin.manifest_hash)?;
    }
    refuse_fork(epoch == pin.epoch && hash != pin.manifest_hash)?;
    let standing = if hash == pin.manifest_hash {
        PurgeStanding::VerifiedHead
    } else {
        PurgeStanding::ChangedSince(Some(pin.manifest_hash))
    };
    Ok((organization_id.to_owned(), standing, false_records))
}

fn refuse_fork(is_fork: bool) -> Result<(), SyncError> {
    if is_fork {
        return Err(contradiction(
            KeyingVerificationCode::Equivocation,
            "this device has verified another state of the document",
        ));
    }
    Ok(())
}

/// The id, the organization, the hash and the epoch of a manifest.
pub(in crate::sync) fn identity_of<'b>(
    bundle: &'b Value,
    id_field: &str,
) -> Result<(&'b str, &'b str, &'b str, i64), SyncError> {
    let state = bundle
        .get("state")
        .ok_or_else(|| SyncError::protocol("purge proof manifest missing state"))?;
    let epoch = state
        .get("epoch")
        .and_then(Value::as_i64)
        .ok_or_else(|| SyncError::protocol("purge proof manifest missing integer epoch"))?;
    Ok((
        req_field(state, id_field, "purge proof state")?,
        req_field(state, "organizationId", "purge proof state")?,
        req_field(bundle, "manifestHash", "purge proof manifest")?,
        epoch,
    ))
}

/// Refuses a proof that contradicts what this device has verified.
pub(in crate::sync) fn contradiction(code: KeyingVerificationCode, what: &str) -> SyncError {
    SyncError::Keying(KeyingRefusal::verification(
        code,
        format!("{CONTRADICTED}{what}"),
    ))
}

/// Marks the refusal of an artifact of the proof as one of the proof.
pub(in crate::sync) fn refused_as_contradiction(err: SyncError) -> SyncError {
    match err {
        SyncError::Keying(mut refusal) if !refusal.message.starts_with(CONTRADICTED) => {
            refusal.message = format!("{CONTRADICTED}{}", refusal.message);
            SyncError::Keying(refusal)
        }
        err => err,
    }
}

/// Whether `message` is of a refusal that [`contradiction`] made or
/// [`refused_as_contradiction`] marked.
pub(in crate::sync) fn is_refused_deletion(message: &str) -> bool {
    message.starts_with(CONTRADICTED)
}
