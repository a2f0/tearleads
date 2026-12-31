//! Ties each group to the one organization that its policy was verified for.
//!
//! A verified policy is held by the group's ID alone, and only the Admins group
//! of the right organization can vouch for its signers. So an administrator of
//! one organization must not get a group of another one verified as their own.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::checkpoints::get_principal_policy_checkpoint;
use tearleads_core::canonical::{StringMap, StringSet};

use crate::sync::SyncError;
use crate::sync::mutations::GroupPrincipalPolicyRef;
use crate::sync::runner::executor_principal_signers::{
    ReferencedGroupTarget, collect_projection_group_refs,
};
use crate::sync::runner::executor_principals::StagedGroupPolicyWarmup;
use crate::sync::trust::organization_admins::unauthorized;
use crate::sync::trust::parse::served_org_parse::ServedProjectionRef;

/// The organizations that the folders of one pass name for each group.
#[derive(Debug, Default)]
pub(in crate::sync) struct GroupClaims(StringMap<StringSet>);

impl GroupClaims {
    pub(in crate::sync) fn of(targets: &[ReferencedGroupTarget]) -> Self {
        let mut claims = Self::default();
        for target in targets {
            if let Some(organizations) = claims.0.get_or_insert_default(&target.head.principal_id) {
                let _ = organizations.insert(target.organization_id.clone());
            }
        }
        claims
    }

    fn is_disputed(&self, group_id: &str) -> bool {
        self.0.get(group_id).is_some_and(|it| it.len() > 1)
    }
}

/// Whether a group may be read and used as one of an organization.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) enum GroupOwner {
    /// Its policy was verified for this organization.
    Same,
    /// Nothing is verified yet, and no other organization claims it.
    Unknown,
    /// It is another organization's, or two claim it and neither is verified.
    /// Nothing is read or stored for it, so a folder that names it is refused.
    Other,
}

/// Who owns the group of `target`, by what this pass or an earlier one verified.
pub(in crate::sync) fn owner_of<S: StoragePort + ?Sized>(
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

/// Refuses a folder or document that names a group which this sync pass did not
/// verify as one of its organization. The pass reads every group of it before.
pub(in crate::sync) fn check_group_owners<S: StoragePort + ?Sized>(
    storage: &mut S,
    staged: &StagedGroupPolicyWarmup,
    projection: ServedProjectionRef<'_>,
) -> Result<(), SyncError> {
    check_owners(storage, staged, projection, |_| false)
}

/// The same outside a sync pass, where only the database says whose a group is.
///
/// `policies` are all that the operation uses. The server sends a folder without
/// the policies of its groups, so a new device may know no owner of one. That is
/// refused only if `policies` has the group: without its policy the operation
/// wraps no key for it, and takes nothing from a signer who has access through it.
pub(crate) fn check_stored_group_owners<S: StoragePort + ?Sized>(
    storage: &mut S,
    projection: ServedProjectionRef<'_>,
    policies: &StringMap<GroupPrincipalPolicyRef>,
) -> Result<(), SyncError> {
    let nothing = StagedGroupPolicyWarmup::default();
    check_owners(storage, &nothing, projection, |group_id| {
        !policies.contains_key(group_id)
    })
}

fn check_owners<S: StoragePort + ?Sized>(
    storage: &mut S,
    staged: &StagedGroupPolicyWarmup,
    projection: ServedProjectionRef<'_>,
    may_be_unknown: impl Fn(&str) -> bool,
) -> Result<(), SyncError> {
    let mut targets = Vec::new();
    collect_projection_group_refs(projection.as_value(), &mut targets);
    let nobody = GroupClaims::default();
    let mut checked: StringMap<StringSet> = StringMap::new();
    for target in &targets {
        let group_id = &target.head.principal_id;
        if !checked
            .get_or_insert_default(&target.organization_id)
            .is_some_and(|groups| groups.insert_str(group_id))
        {
            continue;
        }
        match owner_of(storage, staged, &nobody, target)? {
            GroupOwner::Same => {}
            GroupOwner::Unknown if may_be_unknown(group_id) => {}
            GroupOwner::Unknown | GroupOwner::Other => {
                return Err(unauthorized(format!(
                    "group {group_id} was not verified as one of organization {}",
                    target.organization_id
                )));
            }
        }
    }
    Ok(())
}
