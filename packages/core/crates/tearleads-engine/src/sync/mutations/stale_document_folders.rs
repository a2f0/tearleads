//! Which folders on a document's authorizing paths need a new key.

use std::collections::BTreeSet;

use serde_json::Value;

use super::ancestor_repair::{collect_stale_kek_level_ids, first_stale_kek_level_id};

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
    let paths = doc_projection
        .get("authorizingContainerPaths")?
        .as_array()?;
    for auth_path in paths {
        if let Some(stale_id) = first_stale_kek_level_id(auth_path) {
            let target_id = auth_path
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
                .unwrap_or(&stale_id)
                .to_owned();
            return Some(StaleDocumentContainer {
                container_id: stale_id,
                target_container_id: target_id,
            });
        }
    }
    None
}

pub(crate) fn collect_stale_levels_for_document(
    doc_projection: &Value,
    explicit_container_ids: Option<&[String]>,
) -> Vec<String> {
    let mut ordered = Vec::new();
    let mut seen = BTreeSet::new();
    if let Some(paths) = doc_projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
    {
        for auth_path in paths {
            for cid in collect_stale_kek_level_ids(auth_path) {
                if seen.insert(cid.clone()) {
                    ordered.push(cid);
                }
            }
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
