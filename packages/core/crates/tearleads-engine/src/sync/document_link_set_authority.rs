//! Who may link a document into a folder, or take it out of one.

use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::keying::enums::ContainerAccessLevel;

use super::SyncError;
use super::document_link_set::DocumentLinkSetOp;
use super::document_link_set_bundle::ParsedDocLinkState;
use super::executor::DefaultSyncLaneExecutor;
use super::mutations::{GroupPrincipalPolicyRef, assert_author_access_on_projection};
use super::step_recipient_refresh::{MutationPorts, OutdatedRecipients, held_group};

/// What a change was last checked against. A refusal asks for the next one, because
/// access may have been given since, and the last one decides.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Evidence {
    /// Copies of the document and the folder that this device may still have.
    Cached,
    /// Both as the server has them now.
    Served,
    /// The same, after the groups that may write were read again.
    GroupsReadAgain,
}

impl Evidence {
    /// The same, or [`Self::Served`] if this device has no copies.
    pub(super) fn held(
        self,
        exec: &DefaultSyncLaneExecutor,
        document_id: &str,
        target_container_id: &str,
    ) -> Self {
        let folders = &exec.verified_container_projections;
        if exec.verified_doc_projections.contains_key(document_id)
            || folders.contains_key(target_container_id)
        {
            return self;
        }
        self.max(Self::Served)
    }

    /// Gets what a refused change is checked against next, or `None` if there is
    /// nothing newer. `projections` are those of the document and the target folder.
    ///
    /// # Errors
    /// Returns the error of reading the groups.
    pub(super) fn next<S, H, K, C, R>(
        self,
        ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
        [document, target]: [&Value; 2],
        organization_id: &str,
        now_iso: &str,
    ) -> Result<Option<Self>, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        R: RngPort + ?Sized,
    {
        match self {
            Self::Cached => Ok(Some(Self::Served)),
            Self::Served => {
                let groups = groups_without_author(ports.exec, document, target, organization_id);
                let read = ports.read_again(groups, now_iso)?;
                Ok(read.then_some(Self::GroupsReadAgain))
            }
            Self::GroupsReadAgain => Ok(None),
        }
    }
}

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
        "the author may write to no folder that keeps the document".to_owned(),
    ))
}

/// The groups that may write to the folders of a refused change, but do not have the
/// author as this device last read them. The author may have joined one since.
fn groups_without_author(
    exec: &DefaultSyncLaneExecutor,
    doc_proj: &Value,
    target_proj: &Value,
    organization_id: &str,
) -> OutdatedRecipients {
    let author = &exec.author().signer_user_id;
    let mut outdated = OutdatedRecipients::default();
    let folders = list(doc_proj, "authorizingContainerPaths").chain([target_proj]);
    for bundle in folders.flat_map(|folder| list(folder, "path")) {
        let Some(state) = bundle.get("state") else {
            continue;
        };
        for grant in list(state, "directGrants") {
            let field = |name| grant.get(name).and_then(Value::as_str);
            if field("subjectType") == Some("group")
                && matches!(field("accessLevel"), Some("write" | "admin"))
                && let Some(held) = field("subjectId").and_then(|id| exec.group_policies().get(id))
                && !held.member_user_ids.contains(author)
                && !outdated
                    .groups
                    .iter()
                    .any(|group| group.head.principal_id == held.principal_id)
            {
                outdated.groups.push(held_group(held, organization_id));
            }
        }
    }
    outdated
}

fn list<'v>(value: &'v Value, name: &str) -> impl Iterator<Item = &'v Value> {
    let items = value.get(name).and_then(Value::as_array);
    items.into_iter().flatten()
}

fn leaf_id(container: &Value) -> Option<&str> {
    let leaf = container.get("path")?.as_array()?.last()?;
    leaf.get("state")?.get("containerId")?.as_str()
}
