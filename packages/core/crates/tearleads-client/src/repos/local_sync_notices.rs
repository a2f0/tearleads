//! Repository for the notices of `local_sync_notices` and `folders_left_out`.

use crate::ports::{SqlValue, StoragePort};

use super::{RepoError, exec_sql, opt_text, opt_text_bind, req_text, run_in_savepoint};

/// Maximum `local_sync_notices` rows retained locally.
pub const MAX_LOCAL_SYNC_NOTICES: usize = 200;
/// Kind of the notice on folders that a key change left out.
const FOLDERS_LEFT_OUT: &str = "folders_left_out";
/// The ID of that notice is this and the organization.
const FOLDERS_LEFT_OUT_ID: &str = "folders_left_out:";
const MAX_NAMES_IN_NOTICE: usize = 5;
const MAX_NAME_CHARS_IN_NOTICE: usize = 60;

/// Device-local sync notice row in `local_sync_notices`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalSyncNoticeRecord {
    /// Notice id.
    pub id: String,
    /// Notice kind (`container_move_reverted`, `folders_left_out` or
    /// `group_change_not_made`).
    pub kind: String,
    /// Optional organization id attribution.
    pub organization_id: Option<String>,
    /// Affected object id.
    pub object_id: String,
    /// Closed `SyncRefusalCode`.
    pub refusal_code: String,
    /// User-facing diagnostic message.
    pub message: String,
    /// ISO-8601 creation timestamp.
    pub created_at: String,
}

/// Inserts a `local_sync_notices` row and prunes all overflow beyond
/// [`MAX_LOCAL_SYNC_NOTICES`] (`200`) in one `LIMIT -1 OFFSET` pass atomically
/// inside a savepoint.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::Schema`].
pub fn record_local_sync_notice<S: StoragePort + ?Sized>(
    storage: &mut S,
    notice: &LocalSyncNoticeRecord,
) -> Result<(), RepoError> {
    run_in_savepoint(storage, "record_sync_notice", |tx| {
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "local_sync_notices"
                 (id, kind, organization_id, object_id, refusal_code, message, created_at)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)"#,
            vec![
                SqlValue::Text(notice.id.clone()),
                SqlValue::Text(notice.kind.clone()),
                opt_text_bind(notice.organization_id.as_deref()),
                SqlValue::Text(notice.object_id.clone()),
                SqlValue::Text(notice.refusal_code.clone()),
                SqlValue::Text(notice.message.clone()),
                SqlValue::Text(notice.created_at.clone()),
            ],
        )?;
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "local_sync_notices"
               WHERE id IN (
                 SELECT id FROM "local_sync_notices"
                 ORDER BY created_at DESC, id DESC
                 LIMIT -1 OFFSET ?1
               )"#,
            vec![SqlValue::Integer(
                i64::try_from(MAX_LOCAL_SYNC_NOTICES).unwrap_or(200),
            )],
        )?;
        Ok(())
    })
}

/// Lists the notices of `local_sync_notices` newest first, and then one for each
/// organization with folders left out of a key change ([`record_folders_left_out`]).
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_local_sync_notices<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<LocalSyncNoticeRecord>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT id, kind, organization_id, object_id, refusal_code, message, created_at
           FROM "local_sync_notices"
           ORDER BY created_at DESC, id DESC"#,
        Vec::new(),
    )?;
    let mut notices: Vec<LocalSyncNoticeRecord> = res
        .rows
        .iter()
        .map(|row| {
            Ok(LocalSyncNoticeRecord {
                id: req_text(row, "local_sync_notices", "id")?,
                kind: req_text(row, "local_sync_notices", "kind")?,
                organization_id: opt_text(row, "local_sync_notices", "organization_id")?,
                object_id: req_text(row, "local_sync_notices", "object_id")?,
                refusal_code: req_text(row, "local_sync_notices", "refusal_code")?,
                message: req_text(row, "local_sync_notices", "message")?,
                created_at: req_text(row, "local_sync_notices", "created_at")?,
            })
        })
        .collect::<Result<_, RepoError>>()?;
    notices.extend(list_folders_left_out(storage)?);
    Ok(notices)
}

/// Dismisses a listed notice for good; returns `true` if there was one.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn delete_local_sync_notice<S: StoragePort + ?Sized>(
    storage: &mut S,
    id: &str,
) -> Result<bool, RepoError> {
    let (sql, key) = match id.strip_prefix(FOLDERS_LEFT_OUT_ID) {
        // The rows stay, so the same folders are not reported once more.
        Some(organization_id) => (
            r#"UPDATE "folders_left_out" SET state = 'dismissed'
               WHERE organization_id = ?1 AND state = 'left_out'"#,
            organization_id,
        ),
        None => (r#"DELETE FROM "local_sync_notices" WHERE id = ?1"#, id),
    };
    Ok(exec_sql(storage, sql, vec![SqlValue::Text(key.to_owned())])?.rows_affected > 0)
}

/// Keeps the names of folders that the server lists as deleted, for the notice if a key
/// change leaves them out. Their rows in `containers` are about to go.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn keep_names_of_deleted_folders<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_ids: &[&str],
    now_iso: &str,
) -> Result<(), RepoError> {
    for id in container_ids {
        let _ = exec_sql(
            storage,
            r#"INSERT INTO "folders_left_out"
                 (container_id, organization_id, name, state, recorded_at)
               SELECT id, organization_id, display_name, 'name_kept', ?2 FROM "containers"
               WHERE id = ?1 AND display_name IS NOT NULL
               ON CONFLICT (container_id) DO NOTHING"#,
            vec![
                SqlValue::Text((*id).to_owned()),
                SqlValue::Text(now_iso.to_owned()),
            ],
        )?;
    }
    Ok(())
}

/// Forgets every name that was only kept in case that a notice needs it.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn forget_kept_folder_names<S: StoragePort + ?Sized>(storage: &mut S) -> Result<(), RepoError> {
    let sql = r#"DELETE FROM "folders_left_out" WHERE state = 'name_kept'"#;
    let _ = exec_sql(storage, sql, Vec::new())?;
    Ok(())
}

/// Records folders that got no new key when their group did, because the server says
/// that they were deleted. Call it once such a key change is committed.
///
/// Each is reported once, with the name this device last knew it by, and not at all if
/// it was deleted on this device. The notice belongs to `organization_id`, which signed
/// the change. The one kept with a name is only what the server had listed.
///
/// A name that was kept for this goes, unless a group still has a grant to the folder: a
/// rotation changes one group after the other, and a later one may leave it out.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn record_folders_left_out<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    container_ids: &[&str],
    now_iso: &str,
) -> Result<(), RepoError> {
    for id in container_ids {
        let _ = exec_sql(
            storage,
            r#"INSERT INTO "folders_left_out"
                 (container_id, organization_id, name, state, recorded_at)
               SELECT ?1, ?2, (SELECT display_name FROM "containers" WHERE id = ?1),
                 'left_out', ?3
               WHERE NOT EXISTS (
                 SELECT 1 FROM "container_hydration_tombstones"
                 WHERE container_id = ?1 AND reason = 'deleted' AND cleared = 0
               )
               ON CONFLICT (container_id) DO UPDATE SET
                 organization_id = excluded.organization_id,
                 state = 'left_out',
                 recorded_at = excluded.recorded_at,
                 name = coalesce(excluded.name, folders_left_out.name)
               WHERE folders_left_out.state = 'name_kept'"#,
            vec![
                SqlValue::Text((*id).to_owned()),
                SqlValue::Text(organization_id.to_owned()),
                SqlValue::Text(now_iso.to_owned()),
            ],
        )?;
    }
    let _ = exec_sql(
        storage,
        r#"DELETE FROM "folders_left_out"
           WHERE organization_id = ?1 AND state = 'name_kept' AND NOT EXISTS (
             SELECT 1 FROM "principal_policy_bundles" held
             JOIN json_each(held.current_grants_json) granted
             WHERE held.is_current = 1
               AND json_extract(granted.value, '$.containerId') = folders_left_out.container_id
           )"#,
        vec![SqlValue::Text(organization_id.to_owned())],
    )?;
    Ok(())
}

/// Forgets that a folder was left out, as it has a new key now.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn forget_folder_left_out<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<(), RepoError> {
    let sql = r#"DELETE FROM "folders_left_out" WHERE container_id = ?1"#;
    let _ = exec_sql(storage, sql, vec![SqlValue::Text(container_id.to_owned())])?;
    Ok(())
}

fn list_folders_left_out<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<LocalSyncNoticeRecord>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT organization_id, name, recorded_at FROM "folders_left_out"
           WHERE state = 'left_out'
           ORDER BY organization_id, recorded_at DESC, container_id"#,
        Vec::new(),
    )?;
    // One entry for each organization: its ID, its newest date and the names.
    let mut left_out: Vec<(String, String, Vec<Option<String>>)> = Vec::new();
    for row in &res.rows {
        let organization_id = req_text(row, FOLDERS_LEFT_OUT, "organization_id")?;
        let name = opt_text(row, FOLDERS_LEFT_OUT, "name")?;
        match left_out.last_mut() {
            Some((id, _, names)) if *id == organization_id => names.push(name),
            _ => {
                let newest = req_text(row, FOLDERS_LEFT_OUT, "recorded_at")?;
                left_out.push((organization_id, newest, vec![name]));
            }
        }
    }
    let notice =
        |(organization_id, created_at, names): (String, String, Vec<_>)| LocalSyncNoticeRecord {
            id: format!("{FOLDERS_LEFT_OUT_ID}{organization_id}"),
            kind: FOLDERS_LEFT_OUT.to_owned(),
            object_id: organization_id.clone(),
            organization_id: Some(organization_id),
            refusal_code: "server_rejected".to_owned(),
            message: folders_left_out_message(&names),
            created_at,
        };
    Ok(left_out.into_iter().map(notice).collect())
}

fn folders_left_out_message(names: &[Option<String>]) -> String {
    let known = names
        .iter()
        .flatten()
        .filter(|name| !name.trim().is_empty());
    let mut folders: Vec<String> = known
        .take(MAX_NAMES_IN_NOTICE)
        .map(|name| {
            let short: String = name.chars().take(MAX_NAME_CHARS_IN_NOTICE).collect();
            let cut = if short.len() < name.len() {
                "\u{2026}"
            } else {
                ""
            };
            format!("\u{201c}{short}{cut}\u{201d}")
        })
        .collect();
    match (names.len() - folders.len(), folders.is_empty()) {
        (0, _) => {}
        (1, true) => folders.push("one whose name is not on this device".to_owned()),
        (more, true) => folders.push(format!("{more} whose names are not on this device")),
        (more, false) => folders.push(format!("{more} more")),
    }
    let folders = folders.join(", ");
    format!(
        "The server says that folders you shared were deleted, so they did not get a new key: \
         {folders}. If one of them appears again, nothing is saved in it until it has one."
    )
}
