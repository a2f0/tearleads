//! Root folders that this device refused when it first saw them.
//!
//! The server lists a folder before anything about it is verified, so a refused one
//! has a row like any other. The row stays, because a server that is set right can
//! serve the true folder under the same ID. Until then it is only not shown.

use std::collections::{BTreeMap, BTreeSet};

use crate::ports::StoragePort;

use super::containers::ContainerRecord;
use super::{RepoError, exec_sql, req_text};

/// The operation of an incident about a root folder that the founder of its
/// organization did not make. Its object is the root folder.
pub const ROOT_REFUSED: &str = "organization.founder";

/// `containers` without what may be in a refused root folder.
///
/// Nobody signs the list of folders: the server can list a folder of a refused root
/// in any other folder, and the root not at all. So as long as a root of an
/// organization is refused, only those folders of this organization are shown that
/// this device has verified, and those with a note or a folder in them which only
/// this device has, so that nothing of the user's seems lost. A root that was
/// verified since is not refused any more.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn without_refused_roots<S: StoragePort + ?Sized>(
    storage: &mut S,
    mut containers: Vec<ContainerRecord>,
) -> Result<Vec<ContainerRecord>, RepoError> {
    let refused = read_folders(
        storage,
        r#"SELECT DISTINCT organization_id, object_id FROM "security_incidents"
           WHERE operation = 'organization.founder' AND object_kind = 'container'
             AND organization_id IS NOT NULL AND object_id IS NOT NULL"#,
    )?;
    if refused.is_empty() {
        return Ok(containers);
    }
    let verified = read_folders(
        storage,
        r#"SELECT organization_id, object_id FROM "access_manifest_checkpoints"
           WHERE object_kind = 'container'"#,
    )?;
    let organizations: BTreeSet<&str> = refused
        .difference(&verified)
        .map(|(organization_id, _)| organization_id.as_str())
        .collect();
    if organizations.is_empty() {
        return Ok(containers);
    }
    let notes = exec_sql(
        storage,
        r#"SELECT DISTINCT container_id FROM "document_projection"
           WHERE document_id IS NULL AND container_id IS NOT NULL"#,
        Vec::new(),
    )?;
    let mut with_notes = BTreeSet::new();
    for row in &notes.rows {
        let _ = with_notes.insert(req_text(row, "document_projection", "container_id")?);
    }
    let parents: BTreeMap<&str, Option<&str>> = containers
        .iter()
        .map(|it| (it.id.as_str(), it.parent_id.as_deref()))
        .collect();
    let mut kept = BTreeSet::new();
    for container in &containers {
        if container.server_created_at.is_some() && !with_notes.contains(&container.id) {
            continue;
        }
        let mut next = Some(container.id.as_str());
        while let Some(id) = next.filter(|id| kept.insert((*id).to_owned())) {
            next = parents.get(id).copied().flatten();
        }
    }
    containers.retain(|it| {
        !organizations.contains(it.organization_id.as_str())
            || kept.contains(&it.id)
            || verified.contains(&(it.organization_id.clone(), it.id.clone()))
    });
    Ok(containers)
}

/// The organizations and the IDs of the folders that `sql` finds.
fn read_folders<S: StoragePort + ?Sized>(
    storage: &mut S,
    sql: &str,
) -> Result<BTreeSet<(String, String)>, RepoError> {
    let found = exec_sql(storage, sql, Vec::new())?;
    let mut folders = BTreeSet::new();
    for row in &found.rows {
        let field = |name| req_text(row, "folders", name);
        let _ = folders.insert((field("organization_id")?, field("object_id")?));
    }
    Ok(folders)
}
