//! Cryptographically verified reconciliation of local-only pre-login root and
//! system containers into the session user's verified remote counterparts.
//!
//! Security invariant (matching `reconciliationTargets.ts`): an unsigned login
//! response or parent-lane listing never authorizes folding pre-login local
//! data into a remote container. Before moving any local child, document, or
//! intent, we fetch and cryptographically verify the target's
//! `ContainerWriterProjection` and prove that the epoch-1 `container.create`
//! manifest of the target (and its ancestor root for system containers) was
//! signed by the authenticated session user. The user has signed the root of every
//! shared organization that they founded too, so the root must also belong to a
//! personal organization (`require_personal_root`, which the folds call).

use serde_json::Value;
use tearleads_client::repos::containers::VerifiedSessionRoot;
use tearleads_core::canonical::StringSet;

use crate::auth::derive_registration_organization_id;
use crate::sync::SyncError;
pub(crate) use crate::sync::crawl::local_root_reconcile_fold::{FoldTarget, fold_local_container};
pub use crate::sync::crawl::local_root_reconcile_fold::{
    reconcile_local_container, reconcile_local_container_in_tx,
};
use crate::sync::ids::{ContainerId, OrganizationId};

/// Target for [`reconcile_local_container`]: either the personal root container
/// or one of its direct system-slot child containers.
#[derive(Debug, Clone, Copy)]
pub enum LocalReconcileTarget<'a> {
    /// Fold a pre-login local root into the verified remote personal root.
    Root {
        /// Local-only pre-login root container ID to fold away.
        local_root_id: ContainerId<'a>,
        /// Verified remote personal root container ID.
        remote_root_id: ContainerId<'a>,
    },
    /// Fold a pre-login local system container into the verified remote slot.
    System {
        /// Local-only pre-login system container ID to fold away.
        local_container_id: ContainerId<'a>,
        /// Verified remote system container ID.
        remote_container_id: ContainerId<'a>,
        /// Verified remote personal root container ID.
        remote_root_id: ContainerId<'a>,
        /// Expected system slot name (`contacts`, `trash`, etc.).
        system_slot: &'a str,
    },
}

/// Verified local-container reconciliation request for [`reconcile_local_container`].
#[derive(Debug, Clone, Copy)]
pub struct LocalContainerReconcileInput<'a> {
    /// Personal organization ID owning the verified remote root.
    pub remote_org_id: OrganizationId<'a>,
    /// Root or system-slot target to verify and fold into.
    pub target: LocalReconcileTarget<'a>,
    /// Current ISO-8601 timestamp for local database updates.
    pub now_iso: &'a str,
}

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
    let mut visited: StringSet = StringSet::new();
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

fn validate_root_bundle_state(
    root_bundle: &Value,
    expected_root_id: &str,
    expected_org_id: &str,
    err_msg: &'static str,
) -> Result<(), SyncError> {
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
        return Err(SyncError::crypto(err_msg));
    }
    Ok(())
}

/// The record of an organization's root folder that `creator` made.
pub(crate) fn organization_root(
    organization_id: &str,
    root_id: &str,
    creator: &str,
) -> VerifiedSessionRoot {
    VerifiedSessionRoot {
        organization_id: organization_id.to_owned(),
        container_id: root_id.to_owned(),
        create_signer_user_id: creator.to_owned(),
        root_container_id: root_id.to_owned(),
        root_create_signer_user_id: creator.to_owned(),
        parent_id: None,
        system_slot: None,
    }
}

/// Validates that an already-verified `ContainerWriterProjection` describes the
/// root container of `expected_org_id` (`parentContainerId == null`,
/// `systemSlot == null`) and reports who signed its epoch-1 `container.create`.
///
/// # Errors
/// Returns [`SyncError::Crypto`] when the target does not match identity or
/// topology, or its history does not reach the first manifest.
pub fn verify_root_projection(
    projection: &Value,
    expected_root_id: &str,
    expected_org_id: &str,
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
    validate_root_bundle_state(
        root_bundle,
        expected_root_id,
        expected_org_id,
        "root reconciliation target identity or topology mismatch",
    )?;
    let bundles_by_hash = collect_projection_bundles_by_hash(projection);
    let create_signer =
        trace_create_manifest_signer(root_bundle, &bundles_by_hash, expected_root_id)?;
    Ok(organization_root(
        expected_org_id,
        expected_root_id,
        &create_signer,
    ))
}

/// Like [`verify_root_projection`], for the session user's own root: the user
/// signed its epoch-1 `container.create`.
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
    let verified = verify_root_projection(projection, expected_root_id, expected_org_id)?;
    if verified.create_signer_user_id != session_user_id {
        return Err(SyncError::Crypto(format!(
            "refusing foreign root {expected_root_id} created by {}",
            verified.create_signer_user_id
        )));
    }
    Ok(verified)
}

/// Whether `organization_id` is the personal organization derived from
/// `root_id`. The user has signed the roots of other organizations that they
/// founded too, and those may be shared.
#[must_use]
pub fn is_personal_root(organization_id: &str, root_id: &str) -> bool {
    organization_id == derive_registration_organization_id(root_id)
}

/// Refuses a root folder that is not the one of a personal organization.
///
/// # Errors
/// Returns [`SyncError::Crypto`] for the root of another organization.
pub(in crate::sync) fn require_personal_root(
    organization_id: &str,
    root_id: &str,
) -> Result<(), SyncError> {
    if is_personal_root(organization_id, root_id) {
        return Ok(());
    }
    Err(SyncError::Crypto(format!(
        "root {root_id} does not belong to a personal organization"
    )))
}

/// Who signed the epoch-1 `container.create` of the root that `head` belongs
/// to, read from manifests that this install verified before.
pub(in crate::sync) fn root_creator_in_history(
    head: &Value,
    bundles: &tearleads_core::canonical::StringMap<Value>,
    root_id: &str,
    organization_id: &str,
) -> Result<String, SyncError> {
    validate_root_bundle_state(
        head,
        root_id,
        organization_id,
        "stored manifest is not the organization's root",
    )?;
    let mut by_hash = tearleads_core::canonical::StringMap::new();
    for (hash, bundle) in bundles {
        let _ = by_hash.insert(hash.clone(), bundle);
    }
    trace_create_manifest_signer(head, &by_hash, root_id)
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
    validate_root_bundle_state(
        root_bundle,
        expected_root_id,
        expected_org_id,
        "system reconciliation ancestor root identity or topology mismatch",
    )?;
    let leaf_state = leaf_bundle
        .get("state")
        .ok_or_else(|| SyncError::crypto("system leaf bundle missing state"))?;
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
