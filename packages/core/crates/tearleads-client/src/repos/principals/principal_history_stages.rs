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
    RepoError, TableRow, WritableRow, binds, run_in_savepoint, run_sql, table_row, text_binds,
    writable_row,
};

table_row! { PrincipalHistoryPrefix in "principal_history_prefixes" =>
    scope_id, organization_id, version, identity_bundle_format, head_json, current_json,
    progress, root_hash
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
        run_sql(
            tx,
            r#"INSERT INTO "principal_history_prefixes"
                 (scope_id, organization_id, version, identity_bundle_format,
                  head_json, current_json, progress, root_hash)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
               ON CONFLICT (scope_id) DO UPDATE SET
                 organization_id = excluded.organization_id,
                 version = excluded.version,
                 identity_bundle_format = excluded.identity_bundle_format,
                 head_json = excluded.head_json,
                 current_json = excluded.current_json,
                 progress = excluded.progress,
                 root_hash = excluded.root_hash"#,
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
        if let Some(new_root) = &prefix.root_hash {
            apply_root_deltas_in_tx(
                tx,
                &prefix.scope_id,
                &prefix.organization_id,
                &[PrincipalHistoryRootDelta {
                    hash: new_root.clone(),
                    delta: 1,
                }],
            )?;
        }
        if let Some(prev) = previous {
            if let Some(old_root) = prev.root_hash {
                apply_root_deltas_in_tx(
                    tx,
                    &prev.scope_id,
                    &prev.organization_id,
                    &[PrincipalHistoryRootDelta {
                        hash: old_root,
                        delta: -1,
                    }],
                )?;
            }
            if prev.scope_id != prefix.scope_id || prev.organization_id != prefix.organization_id {
                let _ = reclaim_nodes_in_tx(tx, &prev.scope_id, &prev.organization_id)?;
            }
        }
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
        stage.insert(
            tx,
            "ON CONFLICT (id) DO UPDATE SET
                 organization_id = excluded.organization_id,
                 scope_id = excluded.scope_id,
                 identity_bundle_format = excluded.identity_bundle_format,
                 current_json = excluded.current_json,
                 after_version = excluded.after_version,
                 complete = excluded.complete,
                 touched_at = excluded.touched_at,
                 progress = excluded.progress,
                 root_hash = excluded.root_hash",
        )?;
        if let Some(new_root) = &stage.root_hash {
            apply_root_deltas_in_tx(
                tx,
                &stage.scope_id,
                &stage.organization_id,
                &[PrincipalHistoryRootDelta {
                    hash: new_root.clone(),
                    delta: 1,
                }],
            )?;
        }
        if let Some(prev) = previous {
            if let Some(old_root) = prev.root_hash {
                apply_root_deltas_in_tx(
                    tx,
                    &prev.scope_id,
                    &prev.organization_id,
                    &[PrincipalHistoryRootDelta {
                        hash: old_root,
                        delta: -1,
                    }],
                )?;
            }
            if prev.scope_id != stage.scope_id || prev.organization_id != stage.organization_id {
                let _ = reclaim_nodes_in_tx(tx, &prev.scope_id, &prev.organization_id)?;
            }
        }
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
