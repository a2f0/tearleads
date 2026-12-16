//! Cryptographically verified reconciliation of local-only pre-login root and
//! system containers into the session user's verified remote counterparts.
//!
//! Security invariant (matching `reconciliationTargets.ts`): an unsigned login
//! response or parent-lane listing never authorizes folding pre-login local
//! data into a remote container. Before moving any local child, document, or
//! intent, we fetch and cryptographically verify the target's
//! `ContainerWriterProjection` and prove that the epoch-1 `container.create`
//! manifest of the target (and its ancestor root for system containers) was
//! signed by the authenticated session user.

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_client::repos::containers::VerifiedSessionRoot;

use super::SyncError;
pub use super::local_root_reconcile_fold::{
    reconcile_local_container_in_tx, reconcile_local_root_container,
    reconcile_local_system_container,
};

const MAX_CREATE_LINEAGE_STEPS: usize = 2048;

pub(crate) fn collect_projection_bundles_by_hash(
    projection: &Value,
) -> tearleads_core::canonical::StringMap<&Value> {
    let mut by_hash = tearleads_core::canonical::StringMap::new();
    if let Some(path) = projection.get("path").and_then(Value::as_array) {
        for bundle in path {
            if let Some(mh) = bundle.get("manifestHash").and_then(Value::as_str) {
                let _ = by_hash.insert(mh.to_owned(), bundle);
            }
        }
    }
    if let Some(keks) = projection.get("containerKeks").and_then(Value::as_array) {
        for level in keks {
            if let Some(hist) = level
                .get("containerManifestHistory")
                .and_then(Value::as_array)
            {
                for bundle in hist {
                    if let Some(mh) = bundle.get("manifestHash").and_then(Value::as_str) {
                        let _ = by_hash.insert(mh.to_owned(), bundle);
                    }
                }
            }
        }
    }
    by_hash
}

pub(crate) fn trace_create_manifest_bundle<'a>(
    head: &'a Value,
    bundles_by_hash: &tearleads_core::canonical::StringMap<&'a Value>,
    expected_container_id: &str,
) -> Result<&'a Value, SyncError> {
    let mut current = head;
    let mut visited: BTreeSet<String> = BTreeSet::new();
    for _ in 0..MAX_CREATE_LINEAGE_STEPS {
        let mh = current
            .get("manifestHash")
            .and_then(Value::as_str)
            .ok_or_else(|| SyncError::crypto("container manifest missing manifestHash"))?;
        if !visited.insert(mh.to_owned()) {
            return Err(SyncError::crypto("container manifest lineage is cyclic"));
        }
        let state = current
            .get("state")
            .ok_or_else(|| SyncError::crypto("container manifest missing state"))?;
        if state.get("containerId").and_then(Value::as_str) != Some(expected_container_id) {
            return Err(SyncError::crypto(
                "container manifest lineage containerId mismatch",
            ));
        }
        let Some(prev_hash) = state.get("previousManifestHash").and_then(Value::as_str) else {
            let epoch = state.get("epoch").and_then(Value::as_u64);
            let signed_event = current
                .get("event")
                .and_then(|e| e.get("event").or(Some(e)))
                .ok_or_else(|| {
                    SyncError::crypto("container.create manifest missing signed event")
                })?;
            let event_type = signed_event.get("eventType").and_then(Value::as_str);
            let signer_user = signed_event
                .get("signerUserId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty());
            if epoch != Some(1) || event_type != Some("container.create") {
                return Err(SyncError::Crypto(
                    "container manifest lineage does not start with epoch-1 container.create"
                        .to_owned(),
                ));
            }
            if signer_user.is_none() {
                return Err(SyncError::crypto(
                    "container.create manifest missing signerUserId",
                ));
            }
            return Ok(current);
        };
        current = bundles_by_hash.get(prev_hash).copied().ok_or_else(|| {
            SyncError::Crypto(format!(
                "container manifest lineage missing predecessor {prev_hash}"
            ))
        })?;
    }
    Err(SyncError::crypto(
        "container manifest lineage exceeded maximum steps",
    ))
}

fn trace_create_manifest_signer(
    head: &Value,
    bundles_by_hash: &tearleads_core::canonical::StringMap<&Value>,
    expected_container_id: &str,
) -> Result<String, SyncError> {
    let birth = trace_create_manifest_bundle(head, bundles_by_hash, expected_container_id)?;
    birth
        .get("event")
        .and_then(|e| e.get("event").or(Some(e)))
        .and_then(|ev| ev.get("signerUserId"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| SyncError::crypto("container.create manifest missing signerUserId"))
}

/// Validates that an already-verified `ContainerWriterProjection` describes the
/// session user's own root container (epoch-1 `container.create` signed by
/// `session_user_id`, `parentContainerId == null`, `systemSlot == null`).
///
/// # Errors
/// Returns [`SyncError::Crypto`] when the target does not match identity,
/// topology, or creator-signer requirements.
pub fn verify_root_reconciliation_target(
    projection: &Value,
    expected_root_id: &str,
    expected_org_id: &str,
    session_user_id: &str,
) -> Result<VerifiedSessionRoot, SyncError> {
    let Some([root_bundle]) = projection
        .get("path")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
    else {
        return Err(SyncError::crypto(
            "root reconciliation target must have path length 1",
        ));
    };
    let state = root_bundle
        .get("state")
        .ok_or_else(|| SyncError::crypto("root projection bundle missing state"))?;
    if state.get("containerId").and_then(Value::as_str) != Some(expected_root_id)
        || state.get("organizationId").and_then(Value::as_str) != Some(expected_org_id)
        || state
            .get("parentContainerId")
            .and_then(Value::as_str)
            .is_some()
        || state.get("systemSlot").and_then(Value::as_str).is_some()
    {
        return Err(SyncError::crypto(
            "root reconciliation target identity or topology mismatch",
        ));
    }
    let bundles_by_hash = collect_projection_bundles_by_hash(projection);
    let create_signer =
        trace_create_manifest_signer(root_bundle, &bundles_by_hash, expected_root_id)?;
    if create_signer != session_user_id {
        return Err(SyncError::Crypto(format!(
            "refusing to fold local root into foreign root {expected_root_id} created by {create_signer}"
        )));
    }
    Ok(VerifiedSessionRoot {
        organization_id: expected_org_id.to_owned(),
        container_id: expected_root_id.to_owned(),
        create_signer_user_id: create_signer.clone(),
        root_container_id: expected_root_id.to_owned(),
        root_create_signer_user_id: create_signer,
        parent_id: None,
        system_slot: None,
    })
}

/// Validates that an already-verified `ContainerWriterProjection` describes a
/// system container directly under `expected_root_id` where both the root and
/// system container were created by `session_user_id` on `expected_slot`.
///
/// # Errors
/// Returns [`SyncError::Crypto`] on identity, topology, slot, or creator mismatch.
pub fn verify_system_reconciliation_target(
    projection: &Value,
    expected_container_id: &str,
    expected_root_id: &str,
    expected_org_id: &str,
    expected_slot: &str,
    session_user_id: &str,
) -> Result<VerifiedSessionRoot, SyncError> {
    let Some([root_bundle, leaf_bundle]) = projection
        .get("path")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
    else {
        return Err(SyncError::crypto(
            "system reconciliation target must have path length 2",
        ));
    };
    let root_state = root_bundle
        .get("state")
        .ok_or_else(|| SyncError::crypto("system root bundle missing state"))?;
    let leaf_state = leaf_bundle
        .get("state")
        .ok_or_else(|| SyncError::crypto("system leaf bundle missing state"))?;
    if root_state.get("containerId").and_then(Value::as_str) != Some(expected_root_id)
        || root_state.get("organizationId").and_then(Value::as_str) != Some(expected_org_id)
        || root_state
            .get("parentContainerId")
            .and_then(Value::as_str)
            .is_some()
        || root_state
            .get("systemSlot")
            .and_then(Value::as_str)
            .is_some()
    {
        return Err(SyncError::crypto(
            "system reconciliation ancestor root identity or topology mismatch",
        ));
    }
    if leaf_state.get("containerId").and_then(Value::as_str) != Some(expected_container_id)
        || leaf_state.get("organizationId").and_then(Value::as_str) != Some(expected_org_id)
        || leaf_state.get("parentContainerId").and_then(Value::as_str) != Some(expected_root_id)
        || leaf_state.get("systemSlot").and_then(Value::as_str) != Some(expected_slot)
    {
        return Err(SyncError::crypto(
            "system reconciliation target identity, parent, or systemSlot mismatch",
        ));
    }
    let bundles_by_hash = collect_projection_bundles_by_hash(projection);
    let root_signer =
        trace_create_manifest_signer(root_bundle, &bundles_by_hash, expected_root_id)?;
    let leaf_signer =
        trace_create_manifest_signer(leaf_bundle, &bundles_by_hash, expected_container_id)?;
    if root_signer != session_user_id || leaf_signer != session_user_id {
        return Err(SyncError::Crypto(format!(
            "refusing to fold local system container into {expected_container_id} created by {leaf_signer} under root creator {root_signer}"
        )));
    }
    Ok(VerifiedSessionRoot {
        organization_id: expected_org_id.to_owned(),
        container_id: expected_container_id.to_owned(),
        create_signer_user_id: leaf_signer,
        root_container_id: expected_root_id.to_owned(),
        root_create_signer_user_id: root_signer,
        parent_id: Some(expected_root_id.to_owned()),
        system_slot: Some(expected_slot.to_owned()),
    })
}
