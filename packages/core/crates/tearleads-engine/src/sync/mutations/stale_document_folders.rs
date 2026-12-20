//! Which folders on a document's authorizing paths need a new key.

use std::collections::BTreeSet;

use serde_json::Value;

use super::ancestor_repair::first_stale_kek_level_id;

/// One stale container level detected inside a document writer projection's
/// `authorizingContainerPaths`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StaleDocumentContainer {
    /// Stale container ID (shallowest first).
    pub container_id: String,
    /// Target linked container ID at the leaf of the authorizing path.
    pub target_container_id: String,
}

/// Finds the shallowest stale KEK level across all `authorizingContainerPaths`
/// in a `DocumentWriterProjection` (`firstStaleKekLevelId` across auth paths).
#[must_use]
pub fn first_stale_document_container(doc_projection: &Value) -> Option<StaleDocumentContainer> {
    stale_document_containers(doc_projection).next()
}

/// The shallowest stale level of each authorizing path that has one.
fn stale_document_containers(
    doc_projection: &Value,
) -> impl Iterator<Item = StaleDocumentContainer> + '_ {
    let paths = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array);
    paths.into_iter().flatten().filter_map(|auth_path| {
        let container_id = first_stale_kek_level_id(auth_path)?;
        let target_container_id = auth_path
            .get("containerId")
            .and_then(Value::as_str)
            .or_else(|| {
                auth_path
                    .get("containerKeks")
                    .and_then(Value::as_array)
                    .and_then(|a| a.last())
                    .and_then(|l| l.get("containerId"))
                    .and_then(Value::as_str)
            })
            .unwrap_or(&container_id)
            .to_owned();
        Some(StaleDocumentContainer {
            container_id,
            target_container_id,
        })
    })
}

/// The folders whose whole path has to be renewed before something new is
/// encrypted for the document, and then `explicit_container_ids`.
///
/// These are the folders that the document is in, not the stale ones above them:
/// the new key of a folder makes the one below it stale, which `doc_projection`
/// cannot show yet.
pub(crate) fn collect_document_folders_to_renew(
    doc_projection: &Value,
    explicit_container_ids: Option<&[String]>,
) -> Vec<String> {
    let mut ordered = Vec::new();
    let mut seen = BTreeSet::new();
    for stale in stale_document_containers(doc_projection) {
        if seen.insert(stale.target_container_id.clone()) {
            ordered.push(stale.target_container_id);
        }
    }
    if let Some(ids) = explicit_container_ids {
        for id in ids {
            if !id.is_empty() && seen.insert(id.clone()) {
                ordered.push(id.clone());
            }
        }
    }
    ordered
}
