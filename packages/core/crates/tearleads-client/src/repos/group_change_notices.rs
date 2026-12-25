//! The notice that a saved change of a group was not made.

use crate::ports::{SqlValue, StoragePort};

use super::local_sync_notices::{LocalSyncNoticeRecord, record_local_sync_notice};
use super::{RepoError, exec_sql, opt_text};

/// Kind of the notice, and the start of its ID.
const GROUP_CHANGE_NOT_MADE: &str = "group_change_not_made";

/// What was to change about a group.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GroupChangeKind {
    /// The group was to be created.
    Create,
    /// The group was to be deleted.
    Delete,
    /// A person was to be added.
    AddPerson,
    /// A person was to be removed.
    RemovePerson,
    /// A folder was to be shared with the group, or shared differently.
    ShareFolder,
    /// The group was to lose a folder.
    TakeFolder,
    /// This device does not know any more what was to change.
    Other,
}

/// A change of a group that was not made.
#[derive(Debug, Clone, Copy)]
pub struct UnmadeGroupChange<'a> {
    /// The organization of the group.
    pub organization_id: &'a str,
    /// The group.
    pub group_id: &'a str,
    /// What was to change.
    pub kind: GroupChangeKind,
    /// The person's user ID or the folder's ID, or empty if the change is about neither.
    pub object_id: &'a str,
    /// The hash of the organization's state that the change was to make.
    pub state_hash: &'a str,
    /// Whether another change took the place of this one.
    pub came_second: bool,
}

/// Tells the user that a change of a group was not made. A person, a group or a folder
/// whose name is not on this device is not named, and its ID is not shown either.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::Schema`].
pub fn record_group_change_not_made<S: StoragePort + ?Sized>(
    storage: &mut S,
    change: &UnmadeGroupChange<'_>,
    now_iso: &str,
) -> Result<(), RepoError> {
    // A person's roster profile is a contact, and people name others by it.
    let names = exec_sql(
        storage,
        r#"SELECT
             (SELECT coalesce(n.name, g.name) FROM "organization_read_model_groups" g
              LEFT JOIN "organization_group_names" n
                ON n.organization_id = g.organization_id AND n.group_id = g.group_id
              WHERE g.organization_id = ?1 AND g.group_id = ?2) AS group_name,
             (SELECT coalesce(nullif(p.nickname, ''), trim(p.first_name || ' ' || p.last_name))
              FROM "contact_projection" p
              LEFT JOIN "organization_read_model_directory_users" u
                ON u.organization_id = ?1 AND u.user_id = ?3
              WHERE p.document_id = u.profile_document_id OR p.user_id = ?3
              ORDER BY p.document_id IS u.profile_document_id DESC, p.local_id
              LIMIT 1) AS person_name,
             (SELECT display_name FROM "containers" WHERE id = ?3) AS folder_name"#,
        vec![
            SqlValue::Text(change.organization_id.to_owned()),
            SqlValue::Text(change.group_id.to_owned()),
            SqlValue::Text(change.object_id.to_owned()),
        ],
    )?;
    let name = |column, unnamed: &str| {
        let row = names.rows.first();
        row.and_then(|row| opt_text(row, GROUP_CHANGE_NOT_MADE, column).ok()?)
            .filter(|name| !name.trim().is_empty())
            .unwrap_or_else(|| unnamed.to_owned())
    };
    let group = name("group_name", "a group");
    let person = name("person_name", "a person");
    let folder = name("folder_name", "a folder");
    let what = match change.kind {
        GroupChangeKind::Create => "Creating a group".to_owned(),
        GroupChangeKind::Delete => format!("Deleting {group}"),
        GroupChangeKind::AddPerson => format!("Adding {person} to {group}"),
        GroupChangeKind::RemovePerson => format!("Removing {person} from {group}"),
        GroupChangeKind::ShareFolder => format!("Sharing {folder} with {group}"),
        GroupChangeKind::TakeFolder => format!("Taking {folder} from {group}"),
        GroupChangeKind::Other => format!("Changing {group}"),
    };
    let why = if change.came_second {
        "another change came first"
    } else {
        "the server refused it"
    };
    record_local_sync_notice(
        storage,
        &LocalSyncNoticeRecord {
            id: format!("{GROUP_CHANGE_NOT_MADE}:{}", change.state_hash),
            kind: GROUP_CHANGE_NOT_MADE.to_owned(),
            organization_id: Some(change.organization_id.to_owned()),
            object_id: change.group_id.to_owned(),
            refusal_code: "server_rejected".to_owned(),
            message: format!(
                "{what} was not done, because {why}. Look at the group and try again."
            ),
            created_at: now_iso.to_owned(),
        },
    )
}
