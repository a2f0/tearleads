//! Whether a verified state continues the history that this device knows.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint_along,
    get_access_manifest_checkpoint,
};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use crate::sync::SyncError;
use crate::sync::manifest_epoch::hash_at_epoch;

const MAX_CHECKPOINT_LINEAGE_STEPS: usize = 2048;

pub(in crate::sync) fn map_checkpoint_err(err: RepoError) -> SyncError {
    match err {
        RepoError::RollbackDetected(_) => SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::Rollback,
            "access manifest is older than the local checkpoint",
        )),
        RepoError::EquivocationDetected(_) => SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::Equivocation,
            "access manifest conflicts with the local checkpoint",
        )),
        other => SyncError::Repo(other),
    }
}

pub(in crate::sync) fn manifest_descends_from_checkpoint(
    head_hash: &str,
    existing: &AccessManifestCheckpoint,
    links: &StringMap<(Option<String>, i64)>,
) -> bool {
    let mut cursor = Some(head_hash);
    let mut seen = tearleads_core::canonical::StringSet::new();
    while let Some(mh) = cursor {
        if mh == existing.manifest_hash {
            return true;
        }
        if !seen.insert_str(mh) || seen.len() >= MAX_CHECKPOINT_LINEAGE_STEPS {
            return false;
        }
        let Some((prev, epoch)) = links.get(mh) else {
            return false;
        };
        if *epoch < existing.epoch {
            return false;
        }
        cursor = prev.as_deref();
    }
    false
}

/// Advances the checkpoint to `candidate`, whose history `links` shows. `is_newest` is as in
/// [`tearleads_client::repos::restored_checkpoints::VerifiedState`].
pub(in crate::sync) fn advance_checked_checkpoint<S: StoragePort + ?Sized>(
    storage: &mut S,
    candidate: &AccessManifestCheckpoint,
    links: &StringMap<(Option<String>, i64)>,
    is_newest: bool,
) -> Result<(), SyncError> {
    if let Some(existing) = get_access_manifest_checkpoint(
        storage,
        &candidate.object_kind,
        &candidate.organization_id,
        &candidate.object_id,
    )
    .map_err(map_checkpoint_err)?
        && candidate.epoch > existing.epoch
        && !manifest_descends_from_checkpoint(&candidate.manifest_hash, &existing, links)
    {
        return Err(SyncError::Keying(KeyingRefusal::verification(
            KeyingVerificationCode::Equivocation,
            "access manifest does not descend from the local checkpoint",
        )));
    }
    let shown_at = |epoch| hash_at_epoch(&candidate.manifest_hash, epoch, links);
    advance_access_manifest_checkpoint_along(storage, candidate, is_newest, &shown_at)
        .map_or_else(|err| Err(map_checkpoint_err(err)), |_| Ok(()))
}
