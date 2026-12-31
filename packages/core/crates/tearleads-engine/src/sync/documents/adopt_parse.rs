//! Explicit JSON parsing boundary for document birth-manifest matching and
//! adoptable container identity verification.

use serde_json::Value;
use tearleads_client::repos::containers::ContainerRecord;

use crate::sync::crawl::local_root_reconcile::{
    parse_container_lineage_bundle, parse_container_projection_lineage,
    trace_create_manifest_bundle,
};
use crate::sync::documents::adopt_decisions::{
    BirthManifestMatch, REFUSAL_REVALIDATION, check_adoptable_birth_scope,
    check_adoptable_head_scope, classify_birth_manifest_view,
};
use crate::sync::ids::{ContainerId, OrganizationId};

/// Parsed birth-manifest fields extracted from a verified document projection.
pub(crate) struct BirthManifestView<'a> {
    pub(crate) current_org_id: Option<&'a str>,
    pub(crate) birth_org_id: Option<&'a str>,
    pub(crate) birth_signer_user_id: Option<&'a str>,
    pub(crate) birth_linked_container_ids: Option<Vec<&'a str>>,
}

/// Borrowed scope fields extracted from a container manifest `state` object.
#[derive(Clone, Copy)]
pub(crate) struct ContainerStateScopeView<'a> {
    pub(crate) organization_id: Option<&'a str>,
    pub(crate) system_slot: Option<&'a str>,
    pub(crate) parent_container_id: Option<&'a str>,
}

/// Parsed leaf head fields extracted from a verified container projection.
#[derive(Clone, Copy)]
pub(crate) struct AdoptableContainerHeadView<'a> {
    pub(crate) container_id: Option<&'a str>,
    pub(crate) scope: ContainerStateScopeView<'a>,
    pub(crate) metadata_document_id: Option<&'a str>,
}

/// Parsed epoch-1 birth manifest fields traced from a verified container projection.
#[derive(Clone, Copy)]
pub(crate) struct AdoptableContainerBirthView<'a> {
    pub(crate) scope: ContainerStateScopeView<'a>,
    pub(crate) signer_user_id: Option<&'a str>,
}

fn is_birth_manifest(entry: &Value) -> bool {
    let is_create_event = entry
        .get("event")
        .and_then(|e| e.get("event").or(Some(e)))
        .and_then(|ev| ev.get("eventType"))
        .and_then(Value::as_str)
        == Some("document.create");
    let is_epoch_1 = entry
        .get("state")
        .and_then(|s| s.get("epoch"))
        .and_then(Value::as_i64)
        .or_else(|| entry.get("epoch").and_then(Value::as_i64))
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

fn parse_birth_manifest_view(doc_proj: &Value) -> BirthManifestView<'_> {
    let current_org_id = doc_proj
        .get("documentManifest")
        .and_then(|m| m.get("state"))
        .and_then(|s| s.get("organizationId"))
        .and_then(Value::as_str);
    let Some(birth) = birth_manifest(doc_proj) else {
        return BirthManifestView {
            current_org_id,
            birth_org_id: None,
            birth_signer_user_id: None,
            birth_linked_container_ids: None,
        };
    };
    let birth_state = birth.get("state");
    let birth_linked_container_ids = birth_state
        .and_then(|s| s.get("linkedContainerIds"))
        .and_then(Value::as_array)
        .map(|linked| linked.iter().filter_map(Value::as_str).collect());
    BirthManifestView {
        current_org_id,
        birth_org_id: birth_state
            .and_then(|s| s.get("organizationId"))
            .and_then(Value::as_str),
        birth_signer_user_id: birth_signer(birth),
        birth_linked_container_ids,
    }
}

/// Classifies whether a verified document projection's birth manifest belongs
/// to this device's pending create (either for `container_id` or for one of
/// `prior_targets` recorded before a local move).
#[inline(never)]
#[must_use]
pub fn classify_birth_manifest_match(
    doc_proj: &Value,
    expected_org_id: &str,
    container_id: &str,
    prior_targets: &[String],
    author_user_id: &str,
) -> BirthManifestMatch {
    let view = parse_birth_manifest_view(doc_proj);
    classify_birth_manifest_view(
        &view,
        OrganizationId::new(expected_org_id),
        ContainerId::new(container_id),
        prior_targets,
        author_user_id,
    )
}

fn parse_state_scope(state: &Value) -> ContainerStateScopeView<'_> {
    ContainerStateScopeView {
        organization_id: state.get("organizationId").and_then(Value::as_str),
        system_slot: state.get("systemSlot").and_then(Value::as_str),
        parent_container_id: state
            .get("parentContainerId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty()),
    }
}

fn parse_adoptable_container_head(
    projection: &Value,
) -> Result<(&Value, AdoptableContainerHeadView<'_>), (&'static str, String)> {
    let malformed = |msg: &str| (REFUSAL_REVALIDATION, msg.to_owned());
    let leaf = projection
        .get("path")
        .and_then(Value::as_array)
        .and_then(|arr| arr.last())
        .ok_or_else(|| malformed("container projection missing leaf bundle"))?;
    let state = leaf
        .get("state")
        .ok_or_else(|| malformed("leaf bundle missing state"))?;
    let meta = projection.get("metadataDocument");
    let metadata_document_id = meta
        .and_then(|m| m.get("documentId"))
        .and_then(Value::as_str)
        .or_else(|| state.get("metadataDocumentId").and_then(Value::as_str))
        .or_else(|| projection.get("metadataDocumentId").and_then(Value::as_str))
        .filter(|s| !s.is_empty());
    Ok((
        leaf,
        AdoptableContainerHeadView {
            container_id: state.get("containerId").and_then(Value::as_str),
            scope: parse_state_scope(state),
            metadata_document_id,
        },
    ))
}

fn parse_adoptable_container_birth<'a>(
    projection: &'a Value,
    leaf: &'a Value,
    container_id: &str,
) -> Result<AdoptableContainerBirthView<'a>, (&'static str, String)> {
    let malformed = |msg: &str| (REFUSAL_REVALIDATION, msg.to_owned());
    let lineage = parse_container_projection_lineage(projection);
    let birth = trace_create_manifest_bundle(
        parse_container_lineage_bundle(leaf),
        &lineage.bundles_by_hash,
        container_id,
    )
    .map_err(|err| (REFUSAL_REVALIDATION, err.to_string()))?;
    let birth = birth.raw();
    let birth_state = birth
        .get("state")
        .ok_or_else(|| malformed("birth bundle missing state"))?;
    let birth_event = birth
        .get("event")
        .and_then(|e| e.get("event").or(Some(e)))
        .ok_or_else(|| malformed("birth bundle missing signed event"))?;
    Ok(AdoptableContainerBirthView {
        scope: parse_state_scope(birth_state),
        signer_user_id: birth_event.get("signerUserId").and_then(Value::as_str),
    })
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
    if expected_org_id.is_empty() {
        return Err((
            REFUSAL_REVALIDATION,
            "cannot verify remote projection without intended organizationId".to_owned(),
        ));
    }
    let (leaf, head) = parse_adoptable_container_head(projection)?;
    let head_parent_id = check_adoptable_head_scope(&head, container, expected_org_id)?;
    let birth = parse_adoptable_container_birth(projection, leaf, &container.id)?;
    let birth_parent_id = check_adoptable_birth_scope(
        &birth,
        container,
        expected_org_id,
        expected_parent_id,
        expected_signer_user_id,
    )?;
    let meta_doc_id = head
        .metadata_document_id
        .ok_or_else(|| {
            (
                REFUSAL_REVALIDATION,
                "remote projection missing metadataDocumentId".to_owned(),
            )
        })?
        .to_owned();
    Ok((
        meta_doc_id,
        birth_parent_id.to_owned(),
        head_parent_id.to_owned(),
    ))
}
