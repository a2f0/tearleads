//! `verifyContainerParentEdge` of `@tearleads/crypto`: a container cites a
//! manifest its parent has had.

use super::js::{Operand, property};
use crate::keying::{JsValue, KeyingResult, KeyingVerificationCode, refuse, refuse_error};

/// Holds the edge from a container to its parent. `evidence` is what
/// `@tearleads/crypto` read of the two (`containerParentEdgeEvidence`):
/// `{ child, parentHistory }`, the child holding its `parentContainerId` and
/// `parentManifestHash`, and the history one `[containerId, manifestHash]`
/// for each verified manifest of the parent.
///
/// # Errors
///
/// `missing_dependency` for a child that cites no parent, for an empty
/// history, and for a history without the cited manifest; `object_mismatch`
/// for a history that holds a manifest of another container.
pub fn verify_container_parent_edge(evidence: JsValue<'_>) -> KeyingResult<()> {
    const EVIDENCE: &str = "parent edge evidence";
    let missing = |message: &str| refuse(KeyingVerificationCode::MissingDependency, message);
    let child = property(evidence, "child", EVIDENCE)?;
    let parent_id = property(child, "parentContainerId", EVIDENCE)?;
    let parent_hash = property(child, "parentManifestHash", EVIDENCE)?;
    if !parent_id.is_truthy() || !parent_hash.is_truthy() {
        return missing("container parent edge requires a parent manifest hash");
    }
    let Some(history) = property(evidence, "parentHistory", EVIDENCE)?.as_array() else {
        return refuse_error("parent edge evidence holds no history");
    };
    if history.is_empty() {
        return missing("container parent edge requires parent manifest history");
    }
    let mut cited = false;
    for manifest in history.iter() {
        let mut fields = manifest
            .as_array()
            .into_iter()
            .flat_map(crate::keying::JsArray::iter);
        let (Some(container_id), Some(manifest_hash)) = (fields.next(), fields.next()) else {
            return refuse_error("parent edge evidence holds a manifest that is none");
        };
        if !Operand::from(container_id).is(parent_id) {
            return refuse(
                KeyingVerificationCode::ObjectMismatch,
                "container parent edge history contains the wrong parent container",
            );
        }
        cited = cited || Operand::from(manifest_hash).is(parent_hash);
    }
    if !cited {
        return missing("container parent manifest hash is not present in parent history");
    }
    Ok(())
}
