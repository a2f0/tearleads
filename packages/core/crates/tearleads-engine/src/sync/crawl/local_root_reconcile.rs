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

use tearleads_client::repos::containers::VerifiedSessionRoot;
use tearleads_core::canonical::{StringMap, StringSet};

use crate::auth::derive_registration_organization_id;
use crate::sync::SyncError;
pub(crate) use crate::sync::crawl::local_root_reconcile_fold::{FoldTarget, fold_local_container};
pub use crate::sync::crawl::local_root_reconcile_fold::{
    reconcile_local_container, reconcile_local_container_in_tx,
};
pub(crate) use crate::sync::crawl::places::lineage_parse::{
    ContainerLineageBundle, parse_container_lineage_bundle, parse_lineage_bundle_map,
    parse_lineage_bundle_ref_map,
};
pub use crate::sync::crawl::places::lineage_parse::{
    VerifiedContainerProjectionLineage, parse_container_projection_lineage,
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

pub(crate) fn trace_create_manifest_bundle<'a>(
    head: ContainerLineageBundle<'a>,
    bundles_by_hash: &StringMap<ContainerLineageBundle<'a>>,
    expected_container_id: &str,
) -> Result<ContainerLineageBundle<'a>, SyncError> {
    let mut current = head;
    let mut visited: StringSet = StringSet::new();
    for _ in 0..MAX_CREATE_LINEAGE_STEPS {
        let mh = current
            .manifest_hash
            .ok_or_else(|| SyncError::crypto("container manifest missing manifestHash"))?;
        if !visited.insert(mh.to_owned()) {
            return Err(SyncError::crypto("container manifest lineage is cyclic"));
        }
        if !current.has_state {
            return Err(SyncError::crypto("container manifest missing state"));
        }
        if current.container_id != Some(expected_container_id) {
            return Err(SyncError::crypto(
                "container manifest lineage containerId mismatch",
            ));
        }
        let Some(prev_hash) = current.previous_manifest_hash else {
            if !current.has_event {
                return Err(SyncError::crypto(
                    "container.create manifest missing signed event",
                ));
            }
            if current.epoch != Some(1) || current.event_type != Some("container.create") {
                return Err(SyncError::Crypto(
                    "container manifest lineage does not start with epoch-1 container.create"
                        .to_owned(),
                ));
            }
            if current.signer_user_id.is_none() {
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
    head: ContainerLineageBundle<'_>,
    bundles_by_hash: &StringMap<ContainerLineageBundle<'_>>,
    expected_container_id: &str,
) -> Result<String, SyncError> {
    let birth = trace_create_manifest_bundle(head, bundles_by_hash, expected_container_id)?;
    birth
        .signer_user_id
        .map(str::to_owned)
        .ok_or_else(|| SyncError::crypto("container.create manifest missing signerUserId"))
}

fn validate_root_bundle_state(
    root_bundle: ContainerLineageBundle<'_>,
    expected_root_id: &str,
    expected_org_id: &str,
    err_msg: &'static str,
) -> Result<(), SyncError> {
    if !root_bundle.has_state {
        return Err(SyncError::crypto("root projection bundle missing state"));
    }
    if root_bundle.container_id != Some(expected_root_id)
        || root_bundle.organization_id != Some(expected_org_id)
        || root_bundle.parent_container_id.is_some()
        || root_bundle.system_slot.is_some()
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
    lineage: &VerifiedContainerProjectionLineage<'_>,
    expected_root_id: &str,
    expected_org_id: &str,
) -> Result<VerifiedSessionRoot, SyncError> {
    let Some([root_bundle]) = lineage.path.as_deref() else {
        return Err(SyncError::crypto(
            "root reconciliation target must have path length 1",
        ));
    };
    validate_root_bundle_state(
        *root_bundle,
        expected_root_id,
        expected_org_id,
        "root reconciliation target identity or topology mismatch",
    )?;
    let create_signer =
        trace_create_manifest_signer(*root_bundle, &lineage.bundles_by_hash, expected_root_id)?;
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
    lineage: &VerifiedContainerProjectionLineage<'_>,
    expected_root_id: &str,
    expected_org_id: &str,
    session_user_id: &str,
) -> Result<VerifiedSessionRoot, SyncError> {
    let verified = verify_root_projection(lineage, expected_root_id, expected_org_id)?;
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
    head: ContainerLineageBundle<'_>,
    bundles: &StringMap<ContainerLineageBundle<'_>>,
    root_id: &str,
    organization_id: &str,
) -> Result<String, SyncError> {
    validate_root_bundle_state(
        head,
        root_id,
        organization_id,
        "stored manifest is not the organization's root",
    )?;
    trace_create_manifest_signer(head, bundles, root_id)
}

/// Validates that an already-verified `ContainerWriterProjection` describes a
/// system container directly under `expected_root_id` where both the root and
/// system container were created by `session_user_id` on `expected_slot`.
///
/// # Errors
/// Returns [`SyncError::Crypto`] on identity, topology, slot, or creator mismatch.
pub fn verify_system_reconciliation_target(
    lineage: &VerifiedContainerProjectionLineage<'_>,
    expected_container_id: &str,
    expected_root_id: &str,
    expected_org_id: &str,
    expected_slot: &str,
    session_user_id: &str,
) -> Result<VerifiedSessionRoot, SyncError> {
    let Some([root_bundle, leaf_bundle]) = lineage.path.as_deref() else {
        return Err(SyncError::crypto(
            "system reconciliation target must have path length 2",
        ));
    };
    validate_root_bundle_state(
        *root_bundle,
        expected_root_id,
        expected_org_id,
        "system reconciliation ancestor root identity or topology mismatch",
    )?;
    if !leaf_bundle.has_state {
        return Err(SyncError::crypto("system leaf bundle missing state"));
    }
    if leaf_bundle.container_id != Some(expected_container_id)
        || leaf_bundle.organization_id != Some(expected_org_id)
        || leaf_bundle.parent_container_id != Some(expected_root_id)
        || leaf_bundle.system_slot != Some(expected_slot)
    {
        return Err(SyncError::crypto(
            "system reconciliation target identity, parent, or systemSlot mismatch",
        ));
    }
    let root_signer =
        trace_create_manifest_signer(*root_bundle, &lineage.bundles_by_hash, expected_root_id)?;
    let leaf_signer = trace_create_manifest_signer(
        *leaf_bundle,
        &lineage.bundles_by_hash,
        expected_container_id,
    )?;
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
