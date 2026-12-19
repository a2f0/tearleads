//! Who may link a document into a folder, or take it out of one.

use serde_json::Value;
use tearleads_core::keying::enums::ContainerAccessLevel;

use super::SyncError;
use super::document_link_set::DocumentLinkSetOp;
use super::document_link_set_bundle::ParsedDocLinkState;
use super::executor::DefaultSyncLaneExecutor;
use super::mutations::{GroupPrincipalPolicyRef, assert_author_access_on_projection};

/// Refuses a change unless the target folder is in the document's organization
/// and the author may write there and through a folder that keeps the document.
///
/// A link wraps the document's key for the target. That needs only the folder's
/// public key, so nothing later would fail for a folder that the author cannot
/// even read.
///
/// # Errors
/// Returns [`SyncError::Keying`] (`ObjectMismatch`) for another organization and
/// [`SyncError::ContainerAuthorAccess`] for missing access.
pub(super) fn assert_link_set_author_access(
    exec: &DefaultSyncLaneExecutor,
    op: DocumentLinkSetOp,
    doc_proj: &Value,
    target_proj: &Value,
    parsed: &ParsedDocLinkState<'_>,
) -> Result<(), SyncError> {
    let policies: Vec<GroupPrincipalPolicyRef> = exec.group_policies().values().cloned().collect();
    let may_write = |folder: &Value| {
        assert_author_access_on_projection(
            folder,
            &exec.author().signer_user_id,
            &parsed.org_id,
            ContainerAccessLevel::Write,
            &policies,
        )
    };
    may_write(target_proj)?;
    let target_id = leaf_id(target_proj);
    let paths = doc_proj.get("authorizingContainerPaths");
    for folder in paths.and_then(Value::as_array).into_iter().flatten() {
        let keeps_document = leaf_id(folder).is_some_and(|id| {
            parsed.current_linked.iter().any(|linked| linked == id)
                && (op == DocumentLinkSetOp::Link || Some(id) != target_id)
        });
        if !keeps_document {
            continue;
        }
        match may_write(folder) {
            Err(SyncError::ContainerAuthorAccess(_)) => {}
            decided => return decided,
        }
    }
    Err(SyncError::ContainerAuthorAccess(
        "the document is in no other folder that the author may write to".to_owned(),
    ))
}

fn leaf_id(container: &Value) -> Option<&str> {
    let leaf = container.get("path")?.as_array()?.last()?;
    leaf.get("state")?.get("containerId")?.as_str()
}
