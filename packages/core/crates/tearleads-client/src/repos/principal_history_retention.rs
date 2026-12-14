//! Bounded ref-counted Merkle node and stage retention helpers for
//! `principal_history_*`.

use tearleads_core::canonical::StringMap;

use crate::ports::{SqlValue, StoragePort};

use super::principal_history_types::{PrincipalHistoryNode, PrincipalHistoryRootDelta};
use super::{
    RepoError, SQLITE_IN_BATCH_SIZE, exec_sql, in_placeholders, opt_text, req_bool, req_i64,
    req_text,
};

/// Maximum Merkle proof nodes reclaimed per bounded reclamation pass.
pub const MAX_RECLAIMED_HISTORY_NODES: usize = 64;
/// Maximum incomplete stages retained per `(scope_id, organization_id)`.
pub const INCOMPLETE_STAGE_LIMIT: usize = 8;
/// Maximum completed stages retained per `(scope_id, organization_id)`.
pub const COMPLETED_STAGE_LIMIT: usize = 8;
/// Number of newest published completed stages protected ahead of prefix reclamation.
pub(super) const PROTECTED_PUBLISHED_STAGES: i64 = 2;
/// Maximum excess stages deleted per retention pass.
pub(super) const MAX_RECLAIMED_STAGES_PER_PASS: i64 = 16;

pub(super) fn load_nodes_by_hashes<S: StoragePort + ?Sized>(
    tx: &mut S,
    scope_id: &str,
    hashes: &[String],
) -> Result<StringMap<PrincipalHistoryNode>, RepoError> {
    if hashes.is_empty() {
        return Ok(StringMap::new());
    }
    let table = "principal_history_nodes";
    let mut out = StringMap::new();
    for chunk in hashes.chunks(SQLITE_IN_BATCH_SIZE) {
        let ph = in_placeholders(2, chunk.len());
        let mut bindings = Vec::with_capacity(1 + chunk.len());
        bindings.push(SqlValue::Text(scope_id.to_owned()));
        for h in chunk {
            bindings.push(SqlValue::Text(h.clone()));
        }
        let res = exec_sql(
            tx,
            &format!(
                r#"SELECT scope_id, organization_id, hash, reference_count,
                          managed, left_hash, right_hash
                   FROM "principal_history_nodes"
                   WHERE scope_id = ?1 AND hash IN ({ph})"#
            ),
            bindings,
        )?;
        for row in &res.rows {
            let hash = req_text(row, table, "hash")?;
            out.insert(
                hash.clone(),
                PrincipalHistoryNode {
                    scope_id: req_text(row, table, "scope_id")?,
                    organization_id: req_text(row, table, "organization_id")?,
                    hash,
                    reference_count: req_i64(row, table, "reference_count")?,
                    managed: req_bool(row, table, "managed")?,
                    left_hash: opt_text(row, table, "left_hash")?,
                    right_hash: opt_text(row, table, "right_hash")?,
                },
            );
        }
    }
    Ok(out)
}

pub(super) fn upsert_node_row<S: StoragePort + ?Sized>(
    tx: &mut S,
    node: &PrincipalHistoryNode,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        tx,
        r#"INSERT INTO "principal_history_nodes"
             (scope_id, organization_id, hash, reference_count, managed, left_hash, right_hash)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
           ON CONFLICT (scope_id, hash) DO UPDATE SET
             organization_id = excluded.organization_id,
             reference_count = excluded.reference_count,
             managed = excluded.managed,
             left_hash = excluded.left_hash,
             right_hash = excluded.right_hash"#,
        vec![
            SqlValue::Text(node.scope_id.clone()),
            SqlValue::Text(node.organization_id.clone()),
            SqlValue::Text(node.hash.clone()),
            SqlValue::Integer(node.reference_count),
            SqlValue::Integer(i64::from(node.managed)),
            node.left_hash
                .clone()
                .map_or(SqlValue::Null, SqlValue::Text),
            node.right_hash
                .clone()
                .map_or(SqlValue::Null, SqlValue::Text),
        ],
    )?;
    Ok(())
}

pub(super) fn apply_root_deltas_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    scope_id: &str,
    organization_id: &str,
    deltas: &[PrincipalHistoryRootDelta],
) -> Result<(), RepoError> {
    if deltas.is_empty() {
        return Ok(());
    }
    let mut folded: StringMap<i64> = StringMap::new();
    for d in deltas {
        if d.hash.is_empty() || d.delta == 0 {
            continue;
        }
        if let Some(entry) = folded.get_or_insert_with(&d.hash, || 0) {
            *entry += d.delta;
        }
    }
    let hashes: Vec<String> = folded
        .iter()
        .filter(|(_, delta)| **delta != 0)
        .map(|(h, _)| h.clone())
        .collect();
    if hashes.is_empty() {
        return Ok(());
    }
    let mut stored = load_nodes_by_hashes(tx, scope_id, &hashes)?;
    for hash in hashes {
        let delta = folded.get(&hash).copied().unwrap_or(0);
        if let Some(existing) = stored.get_mut(&hash) {
            if delta < 0 && existing.organization_id != organization_id {
                continue;
            }
            existing.reference_count = existing.reference_count.saturating_add(delta).max(0);
            upsert_node_row(tx, existing)?;
        } else if delta > 0 {
            let placeholder = PrincipalHistoryNode {
                scope_id: scope_id.to_owned(),
                organization_id: organization_id.to_owned(),
                hash,
                reference_count: delta,
                managed: false,
                left_hash: None,
                right_hash: None,
            };
            upsert_node_row(tx, &placeholder)?;
        }
    }
    Ok(())
}

/// Reclaims up to [`MAX_RECLAIMED_HISTORY_NODES`] managed proof nodes
/// (`managed = 1 AND reference_count = 0`) in cascading batches via
/// `principal_history_nodes_reclaim_idx`, decrementing surviving children by
/// exact multiplicity.
///
/// Unmanaged placeholder rows (`managed = 0`) are intentionally not deleted by
/// this pass — matching `principalHistoryEvidenceSchema.ts` so pre-index nodes
/// stay available and the reclaim index stays selective. Org resets purge all
/// rows via `clear_org_principal_history_and_archive`.
pub(super) fn reclaim_nodes_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    scope_id: &str,
    organization_id: &str,
) -> Result<usize, RepoError> {
    let mut total_reclaimed = 0_usize;
    while total_reclaimed < MAX_RECLAIMED_HISTORY_NODES {
        let remaining = i64::try_from(MAX_RECLAIMED_HISTORY_NODES - total_reclaimed).unwrap_or(0);
        let res = exec_sql(
            tx,
            r#"SELECT hash, left_hash, right_hash
               FROM "principal_history_nodes"
               WHERE scope_id = ?1
                 AND organization_id = ?2
                 AND managed = 1
                 AND reference_count = 0
               ORDER BY hash ASC
               LIMIT ?3"#,
            vec![
                SqlValue::Text(scope_id.to_owned()),
                SqlValue::Text(organization_id.to_owned()),
                SqlValue::Integer(remaining),
            ],
        )?;
        if res.rows.is_empty() {
            break;
        }
        let table = "principal_history_nodes";
        let mut to_delete = Vec::with_capacity(res.rows.len());
        let mut child_decrements: StringMap<i64> = StringMap::new();
        for row in &res.rows {
            let hash = req_text(row, table, "hash")?;
            to_delete.push(hash);
            if let Some(left) = opt_text(row, table, "left_hash")?
                && let Some(entry) = child_decrements.get_or_insert_with(&left, || 0)
            {
                *entry += 1;
            }
            if let Some(right) = opt_text(row, table, "right_hash")?
                && let Some(entry) = child_decrements.get_or_insert_with(&right, || 0)
            {
                *entry += 1;
            }
        }
        let ph = in_placeholders(2, to_delete.len());
        let mut bindings = Vec::with_capacity(1 + to_delete.len());
        bindings.push(SqlValue::Text(scope_id.to_owned()));
        for h in &to_delete {
            bindings.push(SqlValue::Text(h.clone()));
        }
        let _ = exec_sql(
            tx,
            &format!(
                r#"DELETE FROM "principal_history_nodes"
                   WHERE scope_id = ?1 AND hash IN ({ph})"#
            ),
            bindings,
        )?;
        total_reclaimed += to_delete.len();

        for (child_hash, count) in child_decrements.into_sorted_vec() {
            let _ = exec_sql(
                tx,
                r#"UPDATE "principal_history_nodes"
                   SET reference_count = MAX(reference_count - ?3, 0)
                   WHERE scope_id = ?1 AND organization_id = ?2 AND hash = ?4"#,
                vec![
                    SqlValue::Text(scope_id.to_owned()),
                    SqlValue::Text(organization_id.to_owned()),
                    SqlValue::Integer(count),
                    SqlValue::Text(child_hash),
                ],
            )?;
        }
    }
    Ok(total_reclaimed)
}

pub(super) fn reclaim_completed_stages_for_prefix_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    scope_id: &str,
    organization_id: &str,
    prefix_version: i64,
) -> Result<usize, RepoError> {
    let res = exec_sql(
        tx,
        r#"SELECT id, root_hash
           FROM "principal_history_stages"
           WHERE scope_id = ?1
             AND organization_id = ?2
             AND complete = 1
             AND after_version < ?3
           ORDER BY after_version DESC, touched_at DESC, id ASC
           LIMIT ?4 OFFSET ?5"#,
        vec![
            SqlValue::Text(scope_id.to_owned()),
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Integer(prefix_version),
            SqlValue::Integer(MAX_RECLAIMED_STAGES_PER_PASS),
            SqlValue::Integer(PROTECTED_PUBLISHED_STAGES),
        ],
    )?;
    delete_stage_rows_and_release_roots(tx, scope_id, organization_id, &res.rows)
}

pub(super) fn reclaim_excess_stages_for_writer_in_tx<S: StoragePort + ?Sized>(
    tx: &mut S,
    scope_id: &str,
    organization_id: &str,
    keep_stage_id: &str,
    complete: bool,
) -> Result<usize, RepoError> {
    let mut protected_ids = vec![keep_stage_id.to_owned()];
    if complete {
        let prefix_res = exec_sql(
            tx,
            r#"SELECT version
               FROM "principal_history_prefixes"
               WHERE scope_id = ?1 AND organization_id = ?2
               LIMIT 1"#,
            vec![
                SqlValue::Text(scope_id.to_owned()),
                SqlValue::Text(organization_id.to_owned()),
            ],
        )?;
        if let Some(prefix_row) = prefix_res.rows.first() {
            let prefix_ver = req_i64(prefix_row, "principal_history_prefixes", "version")?;
            let pub_res = exec_sql(
                tx,
                r#"SELECT id
                   FROM "principal_history_stages"
                   WHERE scope_id = ?1
                     AND organization_id = ?2
                     AND complete = 1
                     AND after_version < ?3
                   ORDER BY after_version DESC, touched_at DESC, id ASC
                   LIMIT ?4"#,
                vec![
                    SqlValue::Text(scope_id.to_owned()),
                    SqlValue::Text(organization_id.to_owned()),
                    SqlValue::Integer(prefix_ver),
                    SqlValue::Integer(PROTECTED_PUBLISHED_STAGES),
                ],
            )?;
            for row in &pub_res.rows {
                let id = req_text(row, "principal_history_stages", "id")?;
                if !protected_ids.contains(&id) {
                    protected_ids.push(id);
                }
            }
        }
    }
    let limit = if complete {
        i64::try_from(COMPLETED_STAGE_LIMIT).unwrap_or(8)
    } else {
        i64::try_from(INCOMPLETE_STAGE_LIMIT).unwrap_or(8)
    };
    let protected_len = i64::try_from(protected_ids.len()).unwrap_or(1);
    let offset = limit.saturating_sub(protected_len);
    let ph = in_placeholders(4, protected_ids.len());
    let limit_idx = 4 + protected_ids.len();
    let offset_idx = limit_idx + 1;
    let mut bindings = vec![
        SqlValue::Text(scope_id.to_owned()),
        SqlValue::Text(organization_id.to_owned()),
        SqlValue::Integer(i64::from(complete)),
    ];
    for id in protected_ids {
        bindings.push(SqlValue::Text(id));
    }
    bindings.push(SqlValue::Integer(MAX_RECLAIMED_STAGES_PER_PASS));
    bindings.push(SqlValue::Integer(offset));
    let res = exec_sql(
        tx,
        &format!(
            r#"SELECT id, root_hash
               FROM "principal_history_stages"
               WHERE scope_id = ?1
                 AND organization_id = ?2
                 AND complete = ?3
                 AND id NOT IN ({ph})
               ORDER BY touched_at DESC, id ASC
               LIMIT ?{limit_idx} OFFSET ?{offset_idx}"#
        ),
        bindings,
    )?;
    delete_stage_rows_and_release_roots(tx, scope_id, organization_id, &res.rows)
}

fn delete_stage_rows_and_release_roots<S: StoragePort + ?Sized>(
    tx: &mut S,
    scope_id: &str,
    organization_id: &str,
    rows: &[crate::ports::SqlRow],
) -> Result<usize, RepoError> {
    if rows.is_empty() {
        return Ok(0);
    }
    let table = "principal_history_stages";
    let mut ids = Vec::with_capacity(rows.len());
    let mut deltas = Vec::new();
    for row in rows {
        ids.push(req_text(row, table, "id")?);
        if let Some(root) = opt_text(row, table, "root_hash")? {
            deltas.push(PrincipalHistoryRootDelta {
                hash: root,
                delta: -1,
            });
        }
    }
    let ph = in_placeholders(1, ids.len());
    let _ = exec_sql(
        tx,
        &format!(r#"DELETE FROM "principal_history_stages" WHERE id IN ({ph})"#),
        ids.iter().map(|id| SqlValue::Text(id.clone())).collect(),
    )?;
    apply_root_deltas_in_tx(tx, scope_id, organization_id, &deltas)?;
    Ok(ids.len())
}
