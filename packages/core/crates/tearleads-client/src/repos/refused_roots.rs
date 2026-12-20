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

/// An organization and the ID of a root folder in it.
type Root = (String, String);

/// `containers` without refused root folders and what is below them.
///
/// The server may list a folder without the root that it is in, so a refused root
/// need not be in `containers`. A root that this device has verified since is not
/// refused any more. One that holds a note or a folder which only this device has
/// stays in, so that nothing of the user's seems lost.
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn without_refused_roots<S: StoragePort + ?Sized>(
    storage: &mut S,
    mut containers: Vec<ContainerRecord>,
) -> Result<Vec<ContainerRecord>, RepoError> {
    let refused = exec_sql(
        storage,
        r#"SELECT DISTINCT i.organization_id AS organization_id, i.object_id AS object_id
           FROM "security_incidents" i
           WHERE i.operation = 'organization.founder' AND i.object_kind = 'container'
             AND i.organization_id IS NOT NULL AND i.object_id IS NOT NULL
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
        let field = |name| req_text(row, "security_incidents", name);
        let _ = roots.insert((field("organization_id")?, field("object_id")?));
    }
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
    let by_id: BTreeMap<&str, &ContainerRecord> =
        containers.iter().map(|it| (it.id.as_str(), it)).collect();
    let within: Vec<Option<Root>> = containers
        .iter()
        .map(|it| refused_root_of(it, &by_id, &roots))
        .collect();
    for (container, root) in containers.iter().zip(&within) {
        if let Some(root) = root
            && (container.server_created_at.is_none() || only_here.contains(&container.id))
        {
            let _ = roots.remove(root);
        }
    }
    let mut within = within.into_iter();
    containers.retain(|_| {
        let root = within.next().flatten();
        root.is_none_or(|root| !roots.contains(&root))
    });
    Ok(containers)
}

/// The root of `roots` that `container` is or is below of. A folder of another
/// organization with the same ID is another folder.
fn refused_root_of(
    container: &ContainerRecord,
    by_id: &BTreeMap<&str, &ContainerRecord>,
    roots: &BTreeSet<Root>,
) -> Option<Root> {
    let organization_id = &container.organization_id;
    let mut id = container.id.as_str();
    // A path has no more folders than there are, unless the rows form a loop.
    for _ in 0..=by_id.len() {
        let folder = (organization_id.clone(), id.to_owned());
        if roots.contains(&folder) {
            return Some(folder);
        }
        let row = by_id
            .get(id)
            .filter(|it| it.organization_id == *organization_id)?;
        id = row.parent_id.as_deref()?;
    }
    None
}
