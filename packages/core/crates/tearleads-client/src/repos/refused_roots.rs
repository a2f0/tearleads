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

/// `containers` without refused root folders and what is below them.
///
/// A root that this device has verified since is not refused any more. One that
/// holds a note or a folder which only this device has stays in, so that nothing
/// of the user's seems lost.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn without_refused_roots<S: StoragePort + ?Sized>(
    storage: &mut S,
    mut containers: Vec<ContainerRecord>,
) -> Result<Vec<ContainerRecord>, RepoError> {
    let refused = exec_sql(
        storage,
        r#"SELECT DISTINCT c.id AS id FROM "security_incidents" i
           JOIN "containers" c ON c.id = i.object_id AND c.organization_id = i.organization_id
           WHERE i.operation = 'organization.founder' AND i.object_kind = 'container'
             AND NOT EXISTS (
               SELECT 1 FROM "access_manifest_checkpoints" a
               WHERE a.object_kind = 'container' AND a.object_id = i.object_id
                 AND a.organization_id = i.organization_id)"#,
        Vec::new(),
    )?;
    if refused.rows.is_empty() {
        return Ok(containers);
    }
    let mut roots = BTreeSet::new();
    for row in &refused.rows {
        let _ = roots.insert(req_text(row, "containers", "id")?);
    }
    let below = folders_below(&roots, &containers);
    let notes = exec_sql(
        storage,
        r#"SELECT DISTINCT container_id FROM "document_projection"
           WHERE document_id IS NULL AND container_id IS NOT NULL"#,
        Vec::new(),
    )?;
    let mut only_here = BTreeSet::new();
    for row in &notes.rows {
        let _ = only_here.insert(req_text(row, "document_projection", "container_id")?);
    }
    let unsent = containers
        .iter()
        .filter(|it| it.server_created_at.is_none());
    only_here.extend(unsent.map(|it| it.id.clone()));
    for id in &only_here {
        if let Some(root) = below.get(id) {
            let _ = roots.remove(root);
        }
    }
    containers.retain(|it| below.get(&it.id).is_none_or(|root| !roots.contains(root)));
    Ok(containers)
}

/// The root of `roots` that each folder is or is below of.
fn folders_below(
    roots: &BTreeSet<String>,
    containers: &[ContainerRecord],
) -> BTreeMap<String, String> {
    let mut children: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for container in containers {
        if let Some(parent) = &container.parent_id {
            children.entry(parent).or_default().push(&container.id);
        }
    }
    let mut below = BTreeMap::new();
    for root in roots {
        let mut open = vec![root.as_str()];
        while let Some(id) = open.pop() {
            if below.insert(id.to_owned(), root.clone()).is_none() {
                open.extend(children.get(id).into_iter().flatten());
            }
        }
    }
    below
}
