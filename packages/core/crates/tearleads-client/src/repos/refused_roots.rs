//! Root folders that this device refused when it first saw them.
//!
//! The server lists a folder before anything about it is verified, so a refused one
//! has a row like any other. The row stays, because a server that is set right can
//! serve the true folder under the same ID. Until then it is only not shown.

use tearleads_core::canonical::{StringMap, StringSet};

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
    let mut organizations = StringSet::new();
    for (org_id, folders) in &refused {
        let verified_in_org = verified.get(org_id);
        if folders
            .iter()
            .any(|folder_id| !verified_in_org.is_some_and(|v| v.contains(folder_id)))
        {
            let _ = organizations.insert(org_id.clone());
        }
    }
    if organizations.is_empty() {
        return Ok(containers);
    }
    let notes = exec_sql(
        storage,
        r#"SELECT DISTINCT container_id FROM "document_projection"
           WHERE document_id IS NULL AND container_id IS NOT NULL"#,
        Vec::new(),
    )?;
    let mut with_notes = StringSet::new();
    for row in &notes.rows {
        let _ = with_notes.insert(req_text(row, "document_projection", "container_id")?);
    }
    let mut parents: StringMap<Option<&str>> = StringMap::new();
    for container in &containers {
        let _ = parents.insert(container.id.clone(), container.parent_id.as_deref());
    }
    let mut kept = StringSet::new();
    for container in &containers {
        if container.server_created_at.is_some() && !with_notes.contains(&container.id) {
            continue;
        }
        let mut next = Some(container.id.as_str());
        while let Some(id) = next.filter(|id| kept.insert_str(id)) {
            next = parents.get(id).copied().flatten();
        }
    }
    containers.retain(|it| {
        !organizations.contains(&it.organization_id)
            || kept.contains(&it.id)
            || verified
                .get(&it.organization_id)
                .is_some_and(|folders| folders.contains(&it.id))
    });
    Ok(containers)
}

/// The organizations and the IDs of the folders that `sql` finds.
fn read_folders<S: StoragePort + ?Sized>(
    storage: &mut S,
    sql: &str,
) -> Result<StringMap<StringSet>, RepoError> {
    let found = exec_sql(storage, sql, Vec::new())?;
    let mut folders: StringMap<StringSet> = StringMap::new();
    for row in &found.rows {
        let field = |name| req_text(row, "folders", name);
        let org_id = field("organization_id")?;
        let object_id = field("object_id")?;
        if let Some(in_org) = folders.get_or_insert_default(&org_id) {
            let _ = in_org.insert(object_id);
        }
    }
    Ok(folders)
}
