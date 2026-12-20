//! The groups that [`super::shared_org_rotation`] gives no new key, and why.

use std::sync::Arc;

use serde_json::{Value, json};
use tearleads_client::ports::StoragePort;

use super::member_key_look::{UnfinishedKeyLook, WrappedMember};
use super::personal_org_rotation_trust::{ResolvedRotationTrust, find_group_head_hash};
use super::policy_types::OrganizationAuthorityDescriptor;
use super::shared_org_rotation::{ROTATION_OPERATION, RotationRun, has_outdated_member};
use crate::sync::step_projection_checkpoints::record_keying_security_incident;
use crate::sync::{SyncError, f64_to_u64};

/// A group that keeps its key, although a member's key may have changed.
#[derive(Debug, Clone)]
pub struct KeyRefusal {
    /// The group.
    pub group_id: String,
    /// The member whose keys were refused, if the error is about one.
    pub user_id: Option<String>,
    /// What was wrong.
    pub error: Arc<SyncError>,
}

/// The refusals as the client gets them.
#[must_use]
pub fn encode_key_refusals(refusals: &[KeyRefusal]) -> Vec<Value> {
    refusals
        .iter()
        .map(|refusal| {
            json!({
                "groupId": refusal.group_id,
                "userId": refusal.user_id,
                "reason": refusal.error.to_string(),
            })
        })
        .collect()
}

/// Whether the failure says nothing about what was read or sent.
pub(super) fn is_temporary(err: &SyncError) -> bool {
    #[cfg(feature = "billing")]
    if matches!(err, SyncError::PaymentRequired { .. }) {
        return true;
    }
    err.is_transient_failure()
        || matches!(
            err,
            SyncError::Port(_)
                | SyncError::Repo(_)
                | SyncError::TwoFactorRequired { .. }
                | SyncError::AccountSuspended(_)
                | SyncError::SessionActorChanged { .. }
                | SyncError::HttpStatus {
                    status: 401 | 402 | 409 | 429,
                    ..
                }
        )
}

/// Leaves out the group in the state `state_hash`, so that the others go on.
pub(super) fn refuse_group<S: StoragePort + ?Sized>(
    storage: &mut S,
    api_origin: &str,
    look: &mut UnfinishedKeyLook,
    run: &RotationRun<'_>,
    group: (&str, &str),
    err: SyncError,
) {
    let (group_id, state_hash) = group;
    record_keying_security_incident(
        storage,
        Some(api_origin),
        ROTATION_OPERATION,
        "principal",
        Some(group_id),
        Some(run.organization_id),
        &err,
        run.now_iso,
    );
    let user_id = named_member(look, &err);
    let refusal = KeyRefusal {
        group_id: group_id.to_owned(),
        user_id,
        error: Arc::new(err),
    };
    let _ = look.refused_groups.insert(state_hash.to_owned(), refusal);
}

/// The member that an error names. It does so in its text only.
fn named_member(look: &UnfinishedKeyLook, err: &SyncError) -> Option<String> {
    let text = err.to_string();
    look.groups
        .values()
        .flat_map(|wraps| wraps.iter())
        .find(|wrap| text.contains(&wrap.user_id))
        .map(|wrap| wrap.user_id.clone())
}

/// Whether the group may be wrapped for a key that a member has replaced. Nobody
/// knows that for a refused member whose chain could not be read.
fn may_be_outdated(
    look: &UnfinishedKeyLook,
    trust: &ResolvedRotationTrust,
    wraps: &[WrappedMember],
) -> bool {
    let is_known_to_be_current = |wrap: &WrappedMember| {
        look.chain_of(&wrap.user_id).is_some_and(|chain| {
            f64_to_u64(chain.synced.chain.head_key_epoch)
                .is_ok_and(|current| current <= wrap.user_key_epoch)
        })
    };
    has_outdated_member(wraps, trust)
        || wraps
            .iter()
            .any(|wrap| look.refused.contains_key(&wrap.user_id) && !is_known_to_be_current(wrap))
}

/// Every group that keeps an old key because of a refusal. An administrator whose
/// keys were refused stops all outdated groups, see
/// [`super::shared_org_rotation`].
pub(super) fn list_refusals(
    look: &UnfinishedKeyLook,
    trust: &ResolvedRotationTrust,
    descriptor: &OrganizationAuthorityDescriptor,
) -> Vec<KeyRefusal> {
    let wraps_of = |state_hash: &str| look.groups.get(state_hash).map(Arc::as_ref);
    let admins: &[WrappedMember] = find_group_head_hash(descriptor, &descriptor.admin_group_id)
        .and_then(wraps_of)
        .unwrap_or_default();
    let mut refusals = Vec::new();
    for head in &descriptor.group_heads {
        if let Some(refusal) = look.refused_groups.get(&head.state_hash) {
            refusals.push(refusal.clone());
            continue;
        }
        let wraps = wraps_of(&head.state_hash).unwrap_or_default();
        if !may_be_outdated(look, trust, wraps) {
            continue;
        }
        let is_member = |user_id: &str| wraps.iter().any(|wrap| wrap.user_id == user_id);
        let concerned = wraps
            .iter()
            .chain(admins.iter().filter(|admin| !is_member(&admin.user_id)));
        refusals.extend(concerned.filter_map(|wrap| {
            Some(KeyRefusal {
                group_id: head.principal_id.clone(),
                user_id: Some(wrap.user_id.clone()),
                error: Arc::clone(look.refused.get(&wrap.user_id)?),
            })
        }));
    }
    refusals
}
