//! Who may link a document into a folder, or take it out of one.

use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::keying::enums::ContainerAccessLevel;

use crate::sync::SyncError;
use crate::sync::documents::document_link_set::DocumentLinkSetOp;
use crate::sync::documents::document_link_set_load::{
    VerifiedFolderPathRef, VerifiedFolderSlice, VerifiedLinkSetContainer, VerifiedLinkSetDocument,
};
use crate::sync::documents::document_link_set_parse::{
    ParsedDocLinkState, folder_leaf_id, for_each_folder_write_group,
};
use crate::sync::mutations::{
    ContainerProjectionWire, GroupPrincipalPolicyRef, assert_author_access_on_projection,
};
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_principal_signers::ReferencedGroupTarget;
use crate::sync::steps::repair::step_recipient_refresh::{
    MutationPorts, OutdatedRecipients, held_group,
};

/// What a change was last checked against. A refusal asks for the next one, because
/// access may have been given since, and the last one decides.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(in crate::sync) enum Evidence {
    /// Copies of the document and the folder that this device may still have.
    Cached,
    /// Both as the server has them now.
    Served,
    /// The same, after the groups that may write were read again.
    GroupsReadAgain,
}

impl Evidence {
    /// The same, or [`Self::Served`] if this device has no copies.
    pub(in crate::sync) fn held(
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
    /// nothing newer.
    ///
    /// # Errors
    /// Returns the error of reading the groups.
    pub(in crate::sync::documents) fn next<S, H, K, C, R>(
        self,
        ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
        document: &VerifiedLinkSetDocument,
        target: &VerifiedLinkSetContainer,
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
                let folders = [document.authorizing_slice(), target.as_folder_slice()];
                let groups = groups_without_author(ports.exec, &folders, organization_id);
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
pub(in crate::sync::documents) fn assert_link_set_author_access(
    exec: &DefaultSyncLaneExecutor,
    op: DocumentLinkSetOp,
    doc_proj: &VerifiedLinkSetDocument,
    target_proj: &VerifiedLinkSetContainer,
    parsed: &ParsedDocLinkState<'_>,
) -> Result<(), SyncError> {
    let policies: Vec<GroupPrincipalPolicyRef> = exec.group_policies().values().cloned().collect();
    assert_may_write_with(exec, target_proj.as_folder_path(), parsed.org_id, &policies)?;
    let target_id = folder_leaf_id(target_proj.as_raw());
    for folder in doc_proj.authorizing_slice().iter() {
        let keeps = folder_leaf_id(folder.as_raw()).is_some_and(|id| {
            parsed.current_linked.iter().any(|linked| linked == id)
                && (op == DocumentLinkSetOp::Link || Some(id) != target_id)
        });
        if !keeps {
            continue;
        }
        match assert_may_write_with(exec, folder, parsed.org_id, &policies) {
            Err(SyncError::ContainerAuthorAccess(_)) => {}
            decided => return decided,
        }
    }
    Err(SyncError::ContainerAuthorAccess(
        "the author may write to no folder that keeps the document".to_owned(),
    ))
}

fn assert_may_write_with(
    exec: &DefaultSyncLaneExecutor,
    folder: VerifiedFolderPathRef<'_>,
    organization_id: &str,
    policies: &[GroupPrincipalPolicyRef],
) -> Result<(), SyncError> {
    assert_author_access_on_projection(
        ContainerProjectionWire::from_wire(folder.as_raw()),
        &exec.author().signer_user_id,
        organization_id,
        ContainerAccessLevel::Write,
        policies,
    )
}

#[inline(never)]
fn may_write_with_policies(
    exec: &DefaultSyncLaneExecutor,
    folders: &[VerifiedFolderSlice<'_>],
    organization_id: &str,
    policies: &[GroupPrincipalPolicyRef],
) -> Result<bool, SyncError> {
    for &slice in folders {
        for folder in slice.iter() {
            match assert_may_write_with(exec, folder, organization_id, policies) {
                Err(SyncError::ContainerAuthorAccess(_)) => {}
                decided => return decided.map(|()| true),
            }
        }
    }
    Ok(false)
}

/// Whether the author may write to one of these verified `folders`. A group whose
/// state this device does not hold gives nothing here: see [`groups_without_author`].
///
/// # Errors
/// Returns [`SyncError::Keying`] for a folder of another organization.
pub(in crate::sync) fn may_write_to_one_of(
    exec: &DefaultSyncLaneExecutor,
    folders: &[VerifiedFolderSlice<'_>],
    organization_id: &str,
) -> Result<bool, SyncError> {
    let policies: Vec<GroupPrincipalPolicyRef> = exec.group_policies().values().cloned().collect();
    may_write_with_policies(exec, folders, organization_id, &policies)
}

/// Whether a direct user/owner grant (ignoring group memberships) gives the
/// author write/admin access on at least one of these verified `folders`.
///
/// # Errors
/// Returns [`SyncError::Keying`] for a folder of another organization.
pub(in crate::sync) fn may_write_directly_to_one_of(
    exec: &DefaultSyncLaneExecutor,
    folders: &[VerifiedFolderSlice<'_>],
    organization_id: &str,
) -> Result<bool, SyncError> {
    may_write_with_policies(exec, folders, organization_id, &[])
}

#[inline(never)]
fn collect_write_groups(
    exec: &DefaultSyncLaneExecutor,
    folders: &[VerifiedFolderSlice<'_>],
    organization_id: &str,
    skip_with_author: bool,
) -> OutdatedRecipients {
    let author = &exec.author().signer_user_id;
    let mut outdated = OutdatedRecipients::default();
    for &slice in folders {
        for folder in slice.iter() {
            for_each_folder_write_group(folder.as_raw(), |grant| {
                let id = grant.group_id;
                let group = match exec.group_policies().get(id) {
                    Some(held) if skip_with_author && held.member_user_ids.contains(author) => {
                        return;
                    }
                    Some(held) => Some(held_group(held, organization_id)),
                    None => grant.cited_group(),
                };
                let is_named = |group: &ReferencedGroupTarget| group.head.principal_id == id;
                if !outdated.groups.iter().any(is_named) {
                    outdated.groups.extend(group);
                }
            });
        }
    }
    outdated
}

/// The groups that may write to these `folders`, but do not have the author as this
/// device last read them, or were never read. The author may have joined one since.
pub(in crate::sync) fn groups_without_author(
    exec: &DefaultSyncLaneExecutor,
    folders: &[VerifiedFolderSlice<'_>],
    organization_id: &str,
) -> OutdatedRecipients {
    collect_write_groups(exec, folders, organization_id, true)
}

/// All groups granting write/admin access on these `folders`, including groups
/// whose cached policy still lists the author (used to verify a server 403 when
/// membership may have been revoked before the folder manifest was re-signed).
pub(in crate::sync) fn write_groups_for_refusal(
    exec: &DefaultSyncLaneExecutor,
    folders: &[VerifiedFolderSlice<'_>],
    organization_id: &str,
) -> OutdatedRecipients {
    collect_write_groups(exec, folders, organization_id, false)
}
