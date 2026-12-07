//! `verifyContainerParentEdge` of `@tearleads/crypto`: a container cites a
//! manifest its parent has had.

use super::js::{Operand, property};
use crate::keying::{JsValue, KeyingResult, KeyingVerificationCode, refuse, refuse_error};

/// Which part of a parent's history a call holds. A history too long to
/// cross whole crosses in consecutive parts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ParentHistoryPart {
    /// Whether an earlier part held the manifest the child cites; `None` for
    /// the first part.
    pub cited_before: Option<bool>,
    /// Whether another part follows.
    pub more: bool,
}

impl ParentHistoryPart {
    /// A history that crosses whole.
    pub const WHOLE: Self = Self {
        cited_before: None,
        more: false,
    };
}

/// What a part of a parent's history leaves the edge as.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ParentEdgeStanding {
    /// The history is read to its end and holds the manifest the child cites.
    Held,
    /// More of the history follows: nothing is held yet. `cited` says whether
    /// the manifest the child cites has been met so far.
    Pending {
        /// Whether a part so far held the cited manifest.
        cited: bool,
    },
}

/// Holds the edge from a container to its parent. `evidence` is what
/// `@tearleads/crypto` read of the two (`containerParentEdgeEvidence`):
/// `{ child, parentHistory }`, the child holding its `parentContainerId` and
/// `parentManifestHash`, and the history one `[containerId, manifestHash]`
/// for each verified manifest of the parent, or for those of one `part`.
///
/// # Errors
///
/// `missing_dependency` for a child that cites no parent, for an empty
/// history, and for a history that ends without the cited manifest;
/// `object_mismatch` for a history that holds a manifest of another
/// container.
pub fn verify_container_parent_edge(
    evidence: JsValue<'_>,
    part: ParentHistoryPart,
) -> KeyingResult<ParentEdgeStanding> {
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
        if part != ParentHistoryPart::WHOLE {
            return refuse_error("a part of a parent history holds no manifest");
        }
        return missing("container parent edge requires parent manifest history");
    }
    let mut cited = part.cited_before.unwrap_or(false);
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
    if part.more {
        return Ok(ParentEdgeStanding::Pending { cited });
    }
    if !cited {
        return missing("container parent manifest hash is not present in parent history");
    }
    Ok(ParentEdgeStanding::Held)
}
