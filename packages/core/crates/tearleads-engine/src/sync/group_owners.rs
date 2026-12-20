//! Ties each group to the one organization that its policy was verified for.
//!
//! A verified policy is held by the group's ID alone, and only the Admins group
//! of the right organization can vouch for its signers. So an administrator of
//! one organization must not get a group of another one verified as their own.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::get_principal_policy_checkpoint;

use super::SyncError;
use super::executor_principal_signers::{ReferencedGroupTarget, collect_projection_group_refs};
use super::executor_principals::StagedGroupPolicyWarmup;
use super::organization_admins::unauthorized;

/// The organizations that the folders of one pass name for each group.
#[derive(Debug, Default)]
pub(super) struct GroupClaims(BTreeMap<String, BTreeSet<String>>);

impl GroupClaims {
    pub(super) fn of(targets: &[ReferencedGroupTarget]) -> Self {
        let mut claims = Self::default();
        for target in targets {
            let organizations = claims.0.entry(target.head.principal_id.clone());
            let _ = organizations
                .or_default()
                .insert(target.organization_id.clone());
        }
        claims
    }

    fn is_disputed(&self, group_id: &str) -> bool {
        self.0.get(group_id).is_some_and(|it| it.len() > 1)
    }
}

/// Whether a group may be read and used as one of an organization.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum GroupOwner {
    /// Its policy was verified for this organization.
    Same,
    /// Nothing is verified yet, and no other organization claims it.
    Unknown,
    /// It is another organization's, or two claim it and neither is verified.
    /// Nothing is read or stored for it, so a folder that names it is refused.
    Other,
}

/// Who owns the group of `target`, by what this pass or an earlier one verified.
pub(super) fn owner_of<S: StoragePort + ?Sized>(
    storage: &mut S,
    staged: &StagedGroupPolicyWarmup,
    claims: &GroupClaims,
    target: &ReferencedGroupTarget,
) -> Result<GroupOwner, SyncError> {
    let group_id = &target.head.principal_id;
    let owner = match staged.organization_of(group_id) {
        Some(owner) => Some(owner.to_owned()),
        None => get_principal_policy_checkpoint(storage, "group", group_id)?
            .map(|known| known.organization_id),
    };
    Ok(match owner {
        Some(owner) if owner == target.organization_id => GroupOwner::Same,
        None if !claims.is_disputed(group_id) => GroupOwner::Unknown,
        _ => GroupOwner::Other,
    })
}

/// Refuses a folder or document that names a group of another organization.
pub(super) fn check_group_owners<S: StoragePort + ?Sized>(
    storage: &mut S,
    staged: &StagedGroupPolicyWarmup,
    projection: &Value,
) -> Result<(), SyncError> {
    let mut targets = Vec::new();
    collect_projection_group_refs(projection, &mut targets);
    let nobody = GroupClaims::default();
    let mut checked = BTreeSet::new();
    for target in &targets {
        let group_id = &target.head.principal_id;
        if checked.insert((&target.organization_id, group_id))
            && owner_of(storage, staged, &nobody, target)? != GroupOwner::Same
        {
            return Err(unauthorized(format!(
                "group {group_id} was not verified as one of organization {}",
                target.organization_id
            )));
        }
    }
    Ok(())
}

/// [`check_group_owners`] outside a sync pass, where only the database says whose
/// a group is. The policies that the caller holds do not.
pub(super) fn check_stored_group_owners<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: &Value,
) -> Result<(), SyncError> {
    check_group_owners(storage, &StagedGroupPolicyWarmup::default(), projection)
}
