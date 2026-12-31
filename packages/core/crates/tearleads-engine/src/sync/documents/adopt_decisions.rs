//! Pure decision functions for document/container create adoption,
//! post-adoption link-set deltas, and system-slot local-copy folding.
//!
//! Each function here is called directly by the sync runtime and replayed
//! against kernel-checked Lean 4 vector fixtures in
//! `formal/lean/Tearleads/Sync/` (`lean_sync_vectors.rs`).

use serde_json::Value;
use tearleads_client::repos::containers::ContainerRecord;
use tearleads_client::repos::document_runtime::IntentLinkOperation;
use tearleads_core::canonical::compare_canonical_strings;

use crate::sync::crawl::local_root_reconcile::{
    parse_container_lineage_bundle, parse_container_projection_lineage,
    trace_create_manifest_bundle,
};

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

fn is_birth_manifest(entry: &serde_json::Value) -> bool {
    let is_create_event = entry
        .get("event")
        .and_then(|e| e.get("event").or(Some(e)))
        .and_then(|ev| ev.get("eventType"))
        .and_then(serde_json::Value::as_str)
        == Some("document.create");
    let is_epoch_1 = entry
        .get("state")
        .and_then(|s| s.get("epoch"))
        .and_then(serde_json::Value::as_i64)
        .or_else(|| entry.get("epoch").and_then(serde_json::Value::as_i64))
        == Some(1);
    is_create_event || is_epoch_1
}

fn birth_manifest(doc_proj: &Value) -> Option<&Value> {
    let current = doc_proj.get("documentManifest");
    doc_proj
        .get("documentManifestHistory")
        .and_then(Value::as_array)
        .and_then(|hist| hist.iter().find(|entry| is_birth_manifest(entry)))
        .or_else(|| current.filter(|m| is_birth_manifest(m)))
}

fn birth_signer(birth: &Value) -> Option<&str> {
    birth
        .get("event")
        .and_then(|e| e.get("event").or(Some(e)))
        .and_then(|ev| ev.get("signerUserId"))
        .and_then(Value::as_str)
}

/// The user who signed the creation of the document of a verified projection.
#[must_use]
pub fn document_creator(doc_proj: &Value) -> Option<&str> {
    birth_manifest(doc_proj).and_then(birth_signer)
}

/// Classifies whether a verified document projection's birth manifest belongs
/// to this device's pending create (either for `container_id` or for one of
/// `prior_targets` recorded before a local move).
#[inline(never)]
#[must_use]
pub fn classify_birth_manifest_match(
    doc_proj: &serde_json::Value,
    expected_org_id: &str,
    container_id: &str,
    prior_targets: &[String],
    author_user_id: &str,
) -> BirthManifestMatch {
    let current = doc_proj.get("documentManifest");
    let current_org = current
        .and_then(|m| m.get("state"))
        .and_then(|s| s.get("organizationId"))
        .and_then(serde_json::Value::as_str);
    if current_org != Some(expected_org_id) {
        return BirthManifestMatch::Foreign;
    }
    let Some(birth) = birth_manifest(doc_proj) else {
        return BirthManifestMatch::Foreign;
    };
    let birth_state = birth.get("state");
    let birth_org = birth_state
        .and_then(|s| s.get("organizationId"))
        .and_then(serde_json::Value::as_str);
    if birth_org != Some(expected_org_id)
        || birth_signer(birth).is_some_and(|uid| uid != author_user_id)
    {
        return BirthManifestMatch::Foreign;
    }
    let Some(linked) = birth_state
        .and_then(|s| s.get("linkedContainerIds"))
        .and_then(serde_json::Value::as_array)
    else {
        return BirthManifestMatch::Foreign;
    };
    let birth_linked_ids: Vec<String> = linked
        .iter()
        .filter_map(serde_json::Value::as_str)
        .map(str::to_owned)
        .collect();
    if birth_linked_ids.iter().any(|cid| cid == container_id) {
        return BirthManifestMatch::CurrentTarget { birth_linked_ids };
    }
    if birth_linked_ids
        .iter()
        .any(|cid| prior_targets.iter().any(|prior| prior == cid))
    {
        return BirthManifestMatch::PriorAttemptedTarget { birth_linked_ids };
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

/// Pure selection over a root's child containers, checking legacy v1 first and
/// then current v2 (`allUserSystemContainerSlots` parity).
#[must_use]
pub fn select_contacts_existing_container(
    children: &[ContainerRecord],
    v1_slot: &str,
    v2_slot: Option<&str>,
) -> Option<String> {
    children
        .iter()
        .find(|c| c.system_slot.as_deref() == Some(v1_slot))
        .or_else(|| {
            v2_slot.and_then(|s2| {
                children
                    .iter()
                    .find(|c| c.system_slot.as_deref() == Some(s2))
            })
        })
        .map(|c| c.id.clone())
}

const REFUSAL_FOREIGN: &str = "foreign_container_create";
pub(crate) const REFUSAL_REVALIDATION: &str = "revalidation_refused";

fn check_state_scope<'a>(
    state: &'a Value,
    expected_org_id: &str,
    expected_slot: Option<&str>,
) -> Result<&'a str, &'static str> {
    if state.get("organizationId").and_then(Value::as_str) != Some(expected_org_id) {
        return Err("remote projection belongs to a different organization");
    }
    if state.get("systemSlot").and_then(Value::as_str) != expected_slot {
        return Err("remote projection systemSlot disagrees with local create intent");
    }
    state
        .get("parentContainerId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or("remote projection is a root container, not a child folder")
}

/// Verifies that `projection` belongs to `container` and its epoch-1 birth
/// lineage was created by `expected_signer_user_id` in `expected_org_id` with
/// matching `systemSlot` (and pinned `expected_parent_id` when slotted).
///
/// Returns `(metadata_document_id, birth_parent_id, head_parent_id)` on
/// success, or `(refusal_code, diagnostic_message)` distinguishing
/// `revalidation_refused` (incomplete/corrupt lineage) from
/// `foreign_container_create` (proven foreign signer/org/slot/root mismatch).
///
/// # Errors
/// Returns `(&'static str, String)` refusal code and diagnostic on mismatch.
pub fn verify_adoptable_container_identity(
    projection: &Value,
    container: &ContainerRecord,
    expected_org_id: &str,
    expected_parent_id: &str,
    expected_signer_user_id: &str,
) -> Result<(String, String, String), (&'static str, String)> {
    let malformed = |msg: &str| (REFUSAL_REVALIDATION, msg.to_owned());
    let foreign = |msg: &str| (REFUSAL_FOREIGN, msg.to_owned());
    if expected_org_id.is_empty() {
        return Err(malformed(
            "cannot verify remote projection without intended organizationId",
        ));
    }
    let leaf = projection
        .get("path")
        .and_then(Value::as_array)
        .and_then(|arr| arr.last())
        .ok_or_else(|| malformed("container projection missing leaf bundle"))?;
    let state = leaf
        .get("state")
        .ok_or_else(|| malformed("leaf bundle missing state"))?;
    if state.get("containerId").and_then(Value::as_str) != Some(container.id.as_str()) {
        return Err(malformed("remote projection containerId mismatch"));
    }
    let head_parent_id =
        check_state_scope(state, expected_org_id, container.system_slot.as_deref())
            .map_err(foreign)?;

    let lineage = parse_container_projection_lineage(projection);
    let birth = trace_create_manifest_bundle(
        parse_container_lineage_bundle(leaf),
        &lineage.bundles_by_hash,
        &container.id,
    )
    .map_err(|err| (REFUSAL_REVALIDATION, err.to_string()))?;
    let birth = birth.raw();
    let birth_state = birth
        .get("state")
        .ok_or_else(|| malformed("birth bundle missing state"))?;
    let birth_parent_id = check_state_scope(
        birth_state,
        expected_org_id,
        container.system_slot.as_deref(),
    )
    .map_err(foreign)?;
    if container.system_slot.is_some() && birth_parent_id != expected_parent_id {
        return Err(foreign(
            "remote systemSlot parentContainerId disagrees with local create",
        ));
    }
    let birth_event = birth
        .get("event")
        .and_then(|e| e.get("event").or(Some(e)))
        .ok_or_else(|| malformed("birth bundle missing signed event"))?;
    if birth_event.get("signerUserId").and_then(Value::as_str) != Some(expected_signer_user_id) {
        return Err(foreign("container id was created by a different user"));
    }

    let meta = projection.get("metadataDocument");
    let meta_doc_id = meta
        .and_then(|m| m.get("documentId"))
        .and_then(Value::as_str)
        .or_else(|| state.get("metadataDocumentId").and_then(Value::as_str))
        .or_else(|| projection.get("metadataDocumentId").and_then(Value::as_str))
        .filter(|s| !s.is_empty())
        .ok_or_else(|| malformed("remote projection missing metadataDocumentId"))?
        .to_owned();
    Ok((
        meta_doc_id,
        birth_parent_id.to_owned(),
        head_parent_id.to_owned(),
    ))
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
