//! Repositories for `principal_history_prefixes` and `principal_history_stages`.

use crate::ports::StoragePort;

use super::principal_history_retention::{
    apply_root_deltas_in_tx, reclaim_completed_stages_for_prefix_in_tx,
    reclaim_excess_stages_for_writer_in_tx, reclaim_nodes_in_tx,
};
use super::principal_history_types::{
    PrincipalHistoryPrefix, PrincipalHistoryRootDelta, PrincipalHistoryStage,
};
use super::{
    RepoError, TableRow, WritableRow, binds, run_in_savepoint, table_row, text_binds, upsert,
    writable_row,
};

table_row! { PrincipalHistoryPrefix in "principal_history_prefixes" =>
    scope_id, organization_id, version, identity_bundle_format, head_json, current_json,
    progress, root_hash
}

/// The Merkle root that a stored prefix or stage keeps in
/// `principal_history_nodes`.
struct HeldRoot<'a> {
    scope_id: &'a str,
    organization_id: &'a str,
    root_hash: Option<&'a str>,
}

impl HeldRoot<'_> {
    /// Adds `delta` to the references of the root, if there is one.
    fn count<S: StoragePort + ?Sized>(&self, tx: &mut S, delta: i64) -> Result<(), RepoError> {
        let Some(hash) = self.root_hash.map(str::to_owned) else {
            return Ok(());
        };
        let deltas = [PrincipalHistoryRootDelta { hash, delta }];
        apply_root_deltas_in_tx(tx, self.scope_id, self.organization_id, &deltas)
    }
}

impl PrincipalHistoryPrefix {
    fn held_root(&self) -> HeldRoot<'_> {
        HeldRoot {
            scope_id: &self.scope_id,
            organization_id: &self.organization_id,
            root_hash: self.root_hash.as_deref(),
        }
    }
}

impl PrincipalHistoryStage {
    fn held_root(&self) -> HeldRoot<'_> {
        HeldRoot {
            scope_id: &self.scope_id,
            organization_id: &self.organization_id,
            root_hash: self.root_hash.as_deref(),
        }
    }
}

/// Counts the root of a row that was just written, then lets go of the one that
/// the row held before. The new one comes first, so that a root which stays is
/// never without a reference.
fn hand_over_root<S: StoragePort + ?Sized>(
    tx: &mut S,
    written: &HeldRoot<'_>,
    before: Option<&HeldRoot<'_>>,
) -> Result<(), RepoError> {
    written.count(tx, 1)?;
    let Some(before) = before else {
        return Ok(());
    };
    before.count(tx, -1)?;
    if before.scope_id != written.scope_id || before.organization_id != written.organization_id {
        let _ = reclaim_nodes_in_tx(tx, before.scope_id, before.organization_id)?;
    }
    Ok(())
}

/// Reads `principal_history_prefixes` for `scope_id`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_principal_history_prefix<S: StoragePort + ?Sized>(
    storage: &mut S,
    scope_id: &str,
) -> Result<Option<PrincipalHistoryPrefix>, RepoError> {
    PrincipalHistoryPrefix::first(storage, "WHERE scope_id = ?1", text_binds(&[scope_id]))
}

/// Monotonically saves a `principal_history_prefixes` row inside a `SAVEPOINT`,
/// preserving `progress` when identical, updating root refcount ownership,
/// reclaiming superseded completed stages, and reclaiming zero-refcount nodes.
///
/// Prefixes are disposable recovery hints (not trust pins — trust rests on
/// `principal_policy_checkpoints`), matching `principalHistoryPrefixPersistence.ts`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn save_principal_history_prefix<S: StoragePort + ?Sized>(
    storage: &mut S,
    prefix: &PrincipalHistoryPrefix,
    replaces_rejected: bool,
) -> Result<bool, RepoError> {
    run_in_savepoint(storage, "save_history_prefix", |tx| {
        let previous = get_principal_history_prefix(tx, &prefix.scope_id)?;
        if let Some(prev) = previous.as_ref()
            && prev.version > prefix.version
            && !replaces_rejected
        {
            return Ok(false);
        }
        let progress = match previous.as_ref() {
            Some(prev)
                if !replaces_rejected
                    && prev.version == prefix.version
                    && prev.organization_id == prefix.organization_id
                    && prev.head_json == prefix.head_json
                    && prev.current_json == prefix.current_json =>
            {
                prev.progress.clone()
            }
            _ => prefix.progress.clone(),
        };
        upsert(
            tx,
            PrincipalHistoryPrefix::TABLE,
            PrincipalHistoryPrefix::COLUMNS,
            "scope_id",
            binds![
                &prefix.scope_id,
                &prefix.organization_id,
                prefix.version,
                prefix.identity_bundle_format,
                &prefix.head_json,
                &prefix.current_json,
                progress,
                &prefix.root_hash
            ],
        )?;
        let before = previous.as_ref().map(PrincipalHistoryPrefix::held_root);
        hand_over_root(tx, &prefix.held_root(), before.as_ref())?;
        let _ = reclaim_completed_stages_for_prefix_in_tx(
            tx,
            &prefix.scope_id,
            &prefix.organization_id,
            prefix.version,
        )?;
        let _ = reclaim_nodes_in_tx(tx, &prefix.scope_id, &prefix.organization_id)?;
        Ok(true)
    })
}

writable_row! { PrincipalHistoryStage in "principal_history_stages" =>
    id, organization_id, scope_id, identity_bundle_format, current_json, after_version,
    complete, touched_at, progress, root_hash
}

/// Reads a `principal_history_stages` row by `id`.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_principal_history_stage<S: StoragePort + ?Sized>(
    storage: &mut S,
    id: &str,
) -> Result<Option<PrincipalHistoryStage>, RepoError> {
    PrincipalHistoryStage::first(storage, "WHERE id = ?1", text_binds(&[id]))
}

/// Saves a `principal_history_stages` row with strict CAS on `expected_previous_progress`,
/// updating root refcount ownership and reclaiming excess stages & nodes.
///
/// # Errors
/// Returns [`RepoError::Conflict`] if `expected_previous_progress` does not match,
/// or [`RepoError::Storage`].
pub fn save_principal_history_stage<S: StoragePort + ?Sized>(
    storage: &mut S,
    stage: &PrincipalHistoryStage,
    expected_previous_progress: Option<&str>,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "save_history_stage", |tx| {
        let previous = get_principal_history_stage(tx, &stage.id)?;
        let prev_progress = previous.as_ref().map(|p| p.progress.as_str());
        if prev_progress != expected_previous_progress {
            return Err(RepoError::Conflict(format!(
                "principal history stage {} progress changed concurrently",
                stage.id
            )));
        }
        stage.upsert(tx, "id")?;
        let before = previous.as_ref().map(PrincipalHistoryStage::held_root);
        hand_over_root(tx, &stage.held_root(), before.as_ref())?;
        let _ = reclaim_excess_stages_for_writer_in_tx(
            tx,
            &stage.scope_id,
            &stage.organization_id,
            &stage.id,
            stage.complete,
        )?;
        let _ = reclaim_nodes_in_tx(tx, &stage.scope_id, &stage.organization_id)?;
        Ok(())
    })
}
