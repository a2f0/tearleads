//! Removed folders that a listing has named again (`container_restorations`).
//!
//! The row is a question, not an answer: a verified read of the folder settles it.

use crate::ports::{SqlRow, SqlValue, StoragePort};

use super::{RepoError, exec_sql, req_bool, req_i64, req_text};

const TABLE: &str = "container_restorations";

/// Reads in one session that may settle nothing before a folder has to wait.
const MAX_RESTORATION_TRIES: i64 = 5;

/// A removed folder whose signed state is owed a read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContainerRestoration {
    /// Removed container that a listing named.
    pub container_id: String,
    /// Removal that the listing came after.
    pub generation: i64,
    /// The listed row as JSON.
    pub listed_row: String,
    /// The row's server time.
    pub listed_at: String,
    /// Whether the root lane listed it.
    pub root_lane: bool,
}

/// Number of removals this device has recorded. It changes with every removal, so
/// a host compares it to tell a listing that was on its way while one happened.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn count_container_removals<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<i64, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT coalesce(sum(generation), 0) AS removals FROM "container_hydration_tombstones""#,
        Vec::new(),
    )?;
    res.rows.first().map_or(Ok(0), |row| {
        req_i64(row, "container_hydration_tombstones", "removals")
    })
}

/// Stores that `owed` has to be read, in place of an older listing of the folder.
///
/// A folder that has used up its tries gets one more for each new listing, so a
/// server that keeps listing it causes no more reads than listings.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn owe_container_restoration<S: StoragePort + ?Sized>(
    storage: &mut S,
    owed: &ContainerRestoration,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        storage,
        r#"INSERT INTO "container_restorations" AS held
             (container_id, generation, listed_row, listed_at, root_lane)
           VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT (container_id) DO UPDATE SET
             generation = excluded.generation,
             listed_row = CASE WHEN excluded.listed_at >= held.listed_at
                               THEN excluded.listed_row ELSE held.listed_row END,
             listed_at = max(excluded.listed_at, held.listed_at),
             root_lane = max(excluded.root_lane, held.root_lane),
             tries = min(held.tries, ?6)"#,
        vec![
            SqlValue::Text(owed.container_id.clone()),
            SqlValue::Integer(owed.generation),
            SqlValue::Text(owed.listed_row.clone()),
            SqlValue::Text(owed.listed_at.clone()),
            SqlValue::Integer(i64::from(owed.root_lane)),
            SqlValue::Integer(MAX_RESTORATION_TRIES - 1),
        ],
    )?;
    Ok(())
}

/// Lists the folders that may be read now. One that was read less often comes
/// first, so folders that never verify do not hold up the others.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_owed_container_restorations<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<Vec<ContainerRestoration>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT container_id, generation, listed_row, listed_at, root_lane
             FROM "container_restorations" WHERE tries < ?1 ORDER BY tries, container_id"#,
        vec![SqlValue::Integer(MAX_RESTORATION_TRIES)],
    )?;
    res.rows.iter().map(parse_restoration).collect()
}

/// Reads the question about one folder.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn get_container_restoration<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: &str,
) -> Result<Option<ContainerRestoration>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT container_id, generation, listed_row, listed_at, root_lane
             FROM "container_restorations" WHERE container_id = ?1"#,
        vec![SqlValue::Text(container_id.to_owned())],
    )?;
    res.rows.first().map(parse_restoration).transpose()
}

fn parse_restoration(row: &SqlRow) -> Result<ContainerRestoration, RepoError> {
    Ok(ContainerRestoration {
        container_id: req_text(row, TABLE, "container_id")?,
        generation: req_i64(row, TABLE, "generation")?,
        listed_row: req_text(row, TABLE, "listed_row")?,
        listed_at: req_text(row, TABLE, "listed_at")?,
        root_lane: req_bool(row, TABLE, "root_lane")?,
    })
}

/// Deletes the question about `container_id`, unless a later removal or a newer
/// listing has asked it again since `owed` was loaded.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn settle_container_restoration<S: StoragePort + ?Sized>(
    storage: &mut S,
    owed: &ContainerRestoration,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"DELETE FROM "container_restorations"
           WHERE container_id = ?1 AND generation = ?2 AND listed_row = ?3"#,
        vec![
            SqlValue::Text(owed.container_id.clone()),
            SqlValue::Integer(owed.generation),
            SqlValue::Text(owed.listed_row.clone()),
        ],
    )?;
    Ok(res.rows_affected > 0)
}

/// Counts a read that settled nothing.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn count_container_restoration_try<S: StoragePort + ?Sized>(
    storage: &mut S,
    owed: &ContainerRestoration,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        storage,
        r#"UPDATE "container_restorations" SET tries = tries + 1
           WHERE container_id = ?1 AND generation = ?2"#,
        vec![
            SqlValue::Text(owed.container_id.clone()),
            SqlValue::Integer(owed.generation),
        ],
    )?;
    Ok(())
}

/// Lets every waiting folder be read again, as a new session does, and returns
/// whether there is one.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn renew_container_restoration_tries<S: StoragePort + ?Sized>(
    storage: &mut S,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"UPDATE "container_restorations" SET tries = 0"#,
        Vec::new(),
    )?;
    Ok(res.rows_affected > 0)
}
