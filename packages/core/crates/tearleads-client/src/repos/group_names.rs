//! Repository for `organization_group_names`: the names that this device has
//! read out of the signed policies of an organization's custom groups.

use super::{RepoError, exec_sql, opt_text, opt_text_bind, req_text};
use crate::ports::{SqlValue, StoragePort};

const TABLE: &str = "organization_group_names";

/// What this device has read about the name of a custom group.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredGroupName {
    /// The group.
    pub group_id: String,
    /// The signed state that it was read from. The group may have a newer one.
    pub state_hash: String,
    /// The name, or `None` if the one in that state cannot be read by anybody.
    pub name: Option<String>,
}

/// The current state of a custom group, whose name was not read yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnreadGroupName {
    /// The group.
    pub group_id: String,
    /// Its current signed state, as the organization's group list has it.
    pub state_hash: String,
}

/// Lists what is stored about the names of `organization_id`'s groups.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_group_names<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
) -> Result<Vec<StoredGroupName>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT group_id, state_hash, name FROM "organization_group_names"
           WHERE organization_id = ?1 ORDER BY group_id ASC"#,
        vec![SqlValue::Text(organization_id.to_owned())],
    )?;
    let stored = res.rows.iter().map(|row| {
        Ok(StoredGroupName {
            group_id: req_text(row, TABLE, "group_id")?,
            state_hash: req_text(row, TABLE, "state_hash")?,
            name: opt_text(row, TABLE, "name")?,
        })
    });
    stored.collect()
}

/// Lists the custom groups of `organization_id` whose current state nobody has
/// read a name from.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_unread_group_names<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
) -> Result<Vec<UnreadGroupName>, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT g.group_id, g.state_hash FROM "organization_read_model_groups" g
           WHERE g.organization_id = ?1 AND g.is_builtin = 0 AND g.state_hash IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM "organization_group_names" n
               WHERE n.organization_id = g.organization_id AND n.group_id = g.group_id
                 AND n.state_hash = g.state_hash)
           ORDER BY g.sort_order ASC, g.group_id ASC"#,
        vec![SqlValue::Text(organization_id.to_owned())],
    )?;
    let table = "organization_read_model_groups";
    let unread = res.rows.iter().map(|row| {
        Ok(UnreadGroupName {
            group_id: req_text(row, table, "group_id")?,
            state_hash: req_text(row, table, "state_hash")?,
        })
    });
    unread.collect()
}

/// Remembers the name that `group` has in its state, or that nobody can read it.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn save_group_name<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    group: &UnreadGroupName,
    name: Option<&str>,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        storage,
        r#"INSERT INTO "organization_group_names" (organization_id, group_id, state_hash, name)
           VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT (organization_id, group_id) DO UPDATE SET
             state_hash = excluded.state_hash, name = excluded.name"#,
        vec![
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Text(group.group_id.clone()),
            SqlValue::Text(group.state_hash.clone()),
            opt_text_bind(name),
        ],
    )?;
    Ok(())
}

/// Forgets the names of groups that `organization_id`'s group list no longer has.
pub(super) fn forget_names_of_gone_groups<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
) -> Result<(), RepoError> {
    let _ = exec_sql(
        storage,
        r#"DELETE FROM "organization_group_names"
           WHERE organization_id = ?1 AND group_id NOT IN (
             SELECT group_id FROM "organization_read_model_groups" WHERE organization_id = ?1)"#,
        vec![SqlValue::Text(organization_id.to_owned())],
    )?;
    Ok(())
}
