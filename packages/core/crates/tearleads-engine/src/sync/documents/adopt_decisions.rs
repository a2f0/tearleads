//! Pure decision functions for document/container create adoption,
//! post-adoption link-set deltas, and system-slot local-copy folding.
//!
//! Each function here is called directly by the sync runtime and replayed
//! against kernel-checked Lean 4 vector fixtures in
//! `formal/lean/Tearleads/Sync/` (`lean_sync_vectors.rs`).

use tearleads_client::repos::containers::ContainerRecord;
use tearleads_client::repos::document_runtime::IntentLinkOperation;
use tearleads_core::canonical::compare_canonical_strings;

use crate::sync::documents::adopt_parse::{
    AdoptableContainerBirthView, AdoptableContainerHeadView, BirthManifestView,
    ContainerStateScopeView,
};
pub use crate::sync::documents::adopt_parse::{
    classify_birth_manifest_match, document_creator, verify_adoptable_container_identity,
};
use crate::sync::ids::{ContainerId, OrganizationId};

/// Ownership classification of a conflicted server document's birth manifest
/// relative to this device's current and previously attempted create targets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BirthManifestMatch {
    /// Foreign create (different signer, organization, or unrequested birth container).
    Foreign,
    /// Signed by this user into the current create target container.
    CurrentTarget {
        /// Containers linked by the birth manifest.
        birth_linked_ids: Vec<String>,
    },
    /// Signed by this user into a previously attempted create target recorded
    /// before this device moved the unsynced document locally.
    PriorAttemptedTarget {
        /// Containers linked by the birth manifest.
        birth_linked_ids: Vec<String>,
    },
}

#[inline]
pub(crate) fn classify_birth_manifest_view(
    view: &BirthManifestView<'_>,
    expected_org_id: OrganizationId<'_>,
    container_id: ContainerId<'_>,
    prior_targets: &[String],
    author_user_id: &str,
) -> BirthManifestMatch {
    if view.current_org_id != Some(expected_org_id.as_str())
        || view.birth_org_id != Some(expected_org_id.as_str())
        || view
            .birth_signer_user_id
            .is_some_and(|uid| uid != author_user_id)
    {
        return BirthManifestMatch::Foreign;
    }
    let Some(linked) = view.birth_linked_container_ids.as_deref() else {
        return BirthManifestMatch::Foreign;
    };
    if linked.iter().any(|&cid| cid == container_id.as_str()) {
        return BirthManifestMatch::CurrentTarget {
            birth_linked_ids: linked.iter().map(|&s| s.to_owned()).collect(),
        };
    }
    if linked
        .iter()
        .any(|&cid| prior_targets.iter().any(|prior| prior == cid))
    {
        return BirthManifestMatch::PriorAttemptedTarget {
            birth_linked_ids: linked.iter().map(|&s| s.to_owned()).collect(),
        };
    }
    BirthManifestMatch::Foreign
}

/// Planned non-replace placement delta after adopting a locally moved document
/// create while preserving peer-added container links.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdoptedLinkDelta {
    /// Resulting local link projection (desired first, followed by surviving non-unlinked server links).
    pub local_links: Vec<String>,
    /// `true` when `desired` is already linked on the server (emit `Keep` rather than `Link`).
    pub desired_already_linked: bool,
    /// Birth containers still linked on the server (excluding `desired`) to `Unlink`.
    pub unlink_container_ids: Vec<String>,
}

/// Computes the non-replace post-adoption link delta for moving a newly adopted
/// document to `desired` while preserving any peer-added links outside
/// `birth_linked`. Returns `None` when `desired` is already linked on the
/// server and no other birth link remains to unlink.
#[must_use]
pub fn plan_adopted_document_link_delta(
    birth_linked: &[String],
    server_linked: &[String],
    desired: &str,
) -> Option<AdoptedLinkDelta> {
    let desired_already_linked = server_linked.iter().any(|cid| cid == desired);
    let mut unlink_container_ids: Vec<String> = Vec::new();
    for cid in birth_linked {
        if cid != desired
            && server_linked.iter().any(|linked| linked == cid)
            && !unlink_container_ids.iter().any(|u| u == cid)
        {
            unlink_container_ids.push(cid.clone());
        }
    }
    if desired_already_linked && unlink_container_ids.is_empty() {
        return None;
    }
    let mut local_links: Vec<String> = vec![desired.to_owned()];
    for cid in server_linked {
        if cid != desired
            && !unlink_container_ids.iter().any(|u| u == cid)
            && !local_links.iter().any(|l| l == cid)
        {
            local_links.push(cid.clone());
        }
    }
    Some(AdoptedLinkDelta {
        local_links,
        desired_already_linked,
        unlink_container_ids,
    })
}

/// Merges any wanted container links from an existing replayable
/// `document.placement` intent into an adopted-document move delta so switching
/// the primary folder while `POST /documents` is in flight never drops queued
/// sibling links or unlinks a birth folder the existing intent still wants.
#[must_use]
pub(in crate::sync) fn merge_wanted_links_into_adopted_move(
    delta: &AdoptedLinkDelta,
    server_linked: &[String],
    desired: &str,
    existing_wanted: &[String],
) -> (
    Vec<String>,
    Vec<(IntentLinkOperation, String)>,
    Option<String>,
) {
    let mut local_links = delta.local_links.clone();
    let mut targets: Vec<(IntentLinkOperation, String)> = Vec::new();
    targets.push((
        if delta.desired_already_linked {
            IntentLinkOperation::Keep
        } else {
            IntentLinkOperation::Link
        },
        desired.to_owned(),
    ));
    let mut source_cid: Option<String> = None;
    for cid in &delta.unlink_container_ids {
        if existing_wanted.iter().any(|w| w == cid) {
            if !local_links.iter().any(|l| l == cid) {
                local_links.push(cid.clone());
            }
            targets.push((IntentLinkOperation::Keep, cid.clone()));
        } else {
            if source_cid.is_none() {
                source_cid = Some(cid.clone());
            }
            targets.push((IntentLinkOperation::Unlink, cid.clone()));
        }
    }
    for cid in existing_wanted {
        if !local_links.iter().any(|l| l == cid) {
            local_links.push(cid.clone());
        }
        if cid != desired && !targets.iter().any(|(_, t)| t == cid) {
            let op = if server_linked.iter().any(|s| s == cid) {
                IntentLinkOperation::Keep
            } else {
                IntentLinkOperation::Link
            };
            targets.push((op, cid.clone()));
        }
    }
    tearleads_core::canonical::sort_stable_by(&mut targets, |a, b| {
        compare_canonical_strings(&a.1, &b.1)
    });
    (local_links, targets, source_cid)
}

/// Returns `true` iff adopting a committed container create requires queuing an
/// owed `container.move` intent to `desired_parent_id`. Returning to
/// `birth_parent_id` never overrides a peer move, and matching `head_parent_id`
/// needs no move.
#[must_use]
pub fn needs_owed_container_move(
    birth_parent_id: &str,
    head_parent_id: &str,
    desired_parent_id: &str,
) -> bool {
    desired_parent_id != birth_parent_id && desired_parent_id != head_parent_id
}

/// Returns `true` iff `local` is a local-only system-container copy eligible to
/// fold into `remote_sys_id` on `expected_slot` under `remote_root_id` in
/// `remote_org_id` (covering pre-auth copies with empty `organization_id` under
/// any parent including a kept account root `#3954`, and same-org local copies
/// directly under `remote_root_id`).
#[must_use]
pub fn is_foldable_local_system_copy(
    local: &ContainerRecord,
    remote_sys_id: &str,
    remote_root_id: &str,
    remote_org_id: &str,
    expected_slot: &str,
) -> bool {
    local.id != remote_sys_id
        && local.server_created_at.is_none()
        && local.metadata_document_id.is_none()
        && local.system_slot.as_deref() == Some(expected_slot)
        && (local.organization_id.is_empty()
            || (local.organization_id == remote_org_id
                && local.parent_id.as_deref() == Some(remote_root_id)))
}

/// Pure selection over a root's child containers, checking current v2 first
/// and falling back to pre-enrollment v1 (`allUserSystemContainerSlots` parity).
#[must_use]
pub fn select_contacts_existing_container(
    children: &[ContainerRecord],
    v1_slot: &str,
    v2_slot: Option<&str>,
) -> Option<String> {
    v2_slot
        .and_then(|s2| {
            children
                .iter()
                .find(|c| c.system_slot.as_deref() == Some(s2))
        })
        .or_else(|| {
            children
                .iter()
                .find(|c| c.system_slot.as_deref() == Some(v1_slot))
        })
        .map(|c| c.id.clone())
}

const REFUSAL_FOREIGN: &str = "foreign_container_create";
pub(crate) const REFUSAL_REVALIDATION: &str = "revalidation_refused";

fn check_state_scope<'a>(
    scope: ContainerStateScopeView<'a>,
    expected_org_id: &str,
    expected_slot: Option<&str>,
) -> Result<&'a str, &'static str> {
    if scope.organization_id != Some(expected_org_id) {
        return Err("remote projection belongs to a different organization");
    }
    if scope.system_slot != expected_slot {
        return Err("remote projection systemSlot disagrees with local create intent");
    }
    scope
        .parent_container_id
        .ok_or("remote projection is a root container, not a child folder")
}

#[inline]
pub(crate) fn check_adoptable_head_scope<'a>(
    head: &AdoptableContainerHeadView<'a>,
    container: &ContainerRecord,
    expected_org_id: &str,
) -> Result<&'a str, (&'static str, String)> {
    if head.container_id != Some(container.id.as_str()) {
        return Err((
            REFUSAL_REVALIDATION,
            "remote projection containerId mismatch".to_owned(),
        ));
    }
    check_state_scope(
        head.scope,
        expected_org_id,
        container.system_slot.as_deref(),
    )
    .map_err(|msg| (REFUSAL_FOREIGN, msg.to_owned()))
}

#[inline]
pub(crate) fn check_adoptable_birth_scope<'a>(
    birth: &AdoptableContainerBirthView<'a>,
    container: &ContainerRecord,
    expected_org_id: &str,
    expected_parent_id: &str,
    expected_signer_user_id: &str,
) -> Result<&'a str, (&'static str, String)> {
    let foreign = |msg: &str| (REFUSAL_FOREIGN, msg.to_owned());
    let birth_parent_id = check_state_scope(
        birth.scope,
        expected_org_id,
        container.system_slot.as_deref(),
    )
    .map_err(foreign)?;
    if container.system_slot.is_some() && birth_parent_id != expected_parent_id {
        return Err(foreign(
            "remote systemSlot parentContainerId disagrees with local create",
        ));
    }
    if birth.signer_user_id != Some(expected_signer_user_id) {
        return Err(foreign("container id was created by a different user"));
    }
    Ok(birth_parent_id)
}

#[cfg(test)]
mod merge_move_tests {
    use tearleads_client::repos::document_runtime::IntentLinkOperation;

    use super::{merge_wanted_links_into_adopted_move, plan_adopted_document_link_delta};

    #[test]
    fn switching_primary_in_flight_preserves_existing_sibling_links_and_wanted_birth_folder() {
        let birth = vec!["ctr-a".to_owned()];
        let server = vec!["ctr-a".to_owned()];
        let delta = plan_adopted_document_link_delta(&birth, &server, "ctr-b").unwrap();

        // Case 1: existing replayable intent wants B and C (not birth A) ->
        // keeps B and C linked and still unlinks A.
        let (links, targets, source) = merge_wanted_links_into_adopted_move(
            &delta,
            &server,
            "ctr-b",
            &["ctr-b".to_owned(), "ctr-c".to_owned()],
        );
        assert_eq!(links, vec!["ctr-b", "ctr-c"]);
        assert_eq!(source.as_deref(), Some("ctr-a"));
        assert_eq!(
            targets,
            vec![
                (IntentLinkOperation::Unlink, "ctr-a".to_owned()),
                (IntentLinkOperation::Link, "ctr-b".to_owned()),
                (IntentLinkOperation::Link, "ctr-c".to_owned()),
            ]
        );

        // Case 2: existing replayable intent still wants birth A alongside B and C ->
        // birth A is kept (not unlinked) and source is None (`document.link`).
        let (links2, targets2, source2) = merge_wanted_links_into_adopted_move(
            &delta,
            &server,
            "ctr-b",
            &["ctr-a".to_owned(), "ctr-b".to_owned(), "ctr-c".to_owned()],
        );
        assert_eq!(links2, vec!["ctr-b", "ctr-a", "ctr-c"]);
        assert_eq!(source2, None);
        assert_eq!(
            targets2,
            vec![
                (IntentLinkOperation::Keep, "ctr-a".to_owned()),
                (IntentLinkOperation::Link, "ctr-b".to_owned()),
                (IntentLinkOperation::Link, "ctr-c".to_owned()),
            ]
        );
    }
}
