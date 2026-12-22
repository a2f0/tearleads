//! Where an unsigned listing shows a folder, if its newest verified head says otherwise.
//!
//! A row stays until a verified head names the listed parent, or a later listing agrees with the
//! head. Meanwhile the folder stays in its signed place, and somebody may have moved it.

use tearleads_core::canonical::{StringMap, StringSet};

use crate::ports::{SqlRow, SqlValue, StoragePort};

use super::{RepoError, exec_sql, opt_text, opt_text_bind, req_text};

const LISTED: &str = "container_listed_places";

/// Compares where a listing shows a folder with its signed place, and keeps a difference.
/// Returns the signed parent if there is one.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn compare_listed_place<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    listed_parent_id: Option<&str>,
) -> Result<Option<Option<String>>, RepoError> {
    let sql = "SELECT id,parent_id FROM container_signed_places WHERE id=?1";
    let signed = read_places(storage, "container_signed_places", sql, Some(container_id))?.pop();
    let Some((_, signed)) = signed else {
        return Ok(None);
    };
    if signed.as_deref() == listed_parent_id {
        forget_listed_place(storage, container_id, listed_parent_id, true)?;
        return Ok(None);
    }
    let _ = exec_sql(
        storage,
        "INSERT OR REPLACE INTO container_listed_places(id,parent_id) VALUES(?1,?2)",
        vec![
            SqlValue::Text(container_id.to_owned()),
            opt_text_bind(listed_parent_id),
        ],
    )?;
    Ok(Some(signed))
}

/// Settles where the folder was listed: if that is `parent_id`, or `anywhere`.
pub(super) fn forget_listed_place<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
    parent_id: Option<&str>,
    anywhere: bool,
) -> Result<(), RepoError> {
    let sql = "DELETE FROM container_listed_places WHERE id=?1 AND (?3 OR parent_id IS ?2)";
    let bindings = vec![
        SqlValue::Text(container_id.to_owned()),
        opt_text_bind(parent_id),
        SqlValue::Integer(i64::from(anywhere)),
    ];
    exec_sql(storage, sql, bindings).map(drop)
}

/// The parent that a listing gave the folder, if its signed head does not. The outer `None`
/// means that nothing is in doubt, and the inner one that the folder was listed as a root.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn find_listed_place<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<Option<Option<String>>, RepoError> {
    let sql = "SELECT id,parent_id FROM container_listed_places WHERE id=?1";
    let found = read_places(storage, LISTED, sql, Some(container_id))?.pop();
    Ok(found.map(|(_, parent_id)| parent_id))
}

/// Every folder that was listed outside its signed place, with the listed parent. One whose
/// listed parent has been removed since is left out.
pub(super) fn list_listed_places<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<StringMap<Option<String>>, RepoError> {
    let sql = "SELECT id,parent_id FROM container_listed_places l WHERE NOT EXISTS(SELECT 1 FROM container_hydration_tombstones t WHERE t.container_id=l.parent_id)";
    Ok(StringMap::from_iter(read_places(
        storage, LISTED, sql, None,
    )?))
}

/// The folders that were listed outside their signed places, with all folders in them.
/// Somebody can have moved them, and what is deleted for good before that is read cannot be
/// brought back.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_folders_in_doubt<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<StringSet, RepoError> {
    let sql = "WITH RECURSIVE d(id) AS (SELECT id FROM container_listed_places UNION SELECT c.id FROM containers c JOIN d ON c.parent_id=d.id) SELECT id,NULL parent_id FROM d";
    let found = read_places(storage, LISTED, sql, None)?;
    Ok(StringSet::from_iter(found.into_iter().map(|(id, _)| id)))
}

fn read_places<S: StoragePort + ?Sized>(
    storage: &mut S,
    table: &'static str,
    sql: &str,
    container_id: Option<&str>,
) -> Result<Vec<(String, Option<String>)>, RepoError> {
    let place = |row: &SqlRow| {
        Ok((
            req_text(row, table, "id")?,
            opt_text(row, table, "parent_id")?,
        ))
    };
    let bindings = container_id.map(|id| SqlValue::Text(id.to_owned()));
    let found = exec_sql(storage, sql, bindings.into_iter().collect())?;
    found.rows.iter().map(place).collect()
}
