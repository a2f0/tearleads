//! Stores the folder changes of an automatic key change that the server has acknowledged.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};

use super::http::AdminHttpClient;
use super::personal_org_rotation::PersonalOrgRotationEffects;
use super::policy_mutations::{OrganizationAuthorityDescriptor, PrincipalMemberEnvelope};
use crate::sync::SyncError;
use crate::sync::mutations::{
    ContainerMutationAck, ContainerMutationContext, ContainerMutationPlanHead,
    parse_and_verify_container_mutation_ack, persist_acknowledged_container_mutations_atomically,
    recite_pinned_descendants_best_effort,
};

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub(super) enum GroupRotationState {
    #[default]
    Pending,
    Recovered,
    RotatedThisCall,
}

impl GroupRotationState {
    pub(super) const fn is_done(self) -> bool {
        !matches!(self, Self::Pending)
    }

    pub(super) const fn rotated_this_call(self) -> bool {
        matches!(self, Self::RotatedThisCall)
    }
}

#[derive(Default)]
pub(super) struct RotationProgress {
    pub(super) admins: GroupRotationState,
    pub(super) members: GroupRotationState,
}

impl RotationProgress {
    pub(super) fn from_recovered(
        recovered_group_id: Option<&str>,
        desc: &OrganizationAuthorityDescriptor,
    ) -> Self {
        let state_for = |gid: &str| {
            if recovered_group_id == Some(gid) {
                GroupRotationState::Recovered
            } else {
                GroupRotationState::Pending
            }
        };
        Self {
            admins: state_for(&desc.admin_group_id),
            members: state_for(&desc.member_group_id),
        }
    }
}

pub(super) fn should_rotate_group(
    envelopes: &[PrincipalMemberEnvelope],
    user_id: &str,
    min_user_key_epoch: Option<u64>,
) -> bool {
    min_user_key_epoch.is_none_or(|min_ep| {
        envelopes
            .iter()
            .find(|e| e.user_id == user_id)
            .is_some_and(|e| e.user_key_epoch < min_ep)
    })
}

#[allow(clippy::too_many_arguments)]
pub(super) fn persist_committed_acks<S, H, K, R>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    rng: &mut R,
    organization_id: &str,
    ctx: &ContainerMutationContext<'_>,
    heads: &[ContainerMutationPlanHead],
    response: &Value,
    now_iso: &str,
    effects: &mut PersonalOrgRotationEffects,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    if heads.is_empty() {
        return Ok(());
    }
    let ack_items = response
        .pointer("/groupPolicy/containerMutations")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            SyncError::protocol("personal org rotation commit omitted containerMutations acks")
        })?;
    if ack_items.len() != heads.len() {
        return Err(SyncError::protocol(
            "personal org rotation commit returned mismatched containerMutations ack count",
        ));
    }
    let acks: Vec<ContainerMutationAck> = heads
        .iter()
        .zip(ack_items.iter())
        .map(|(h, a)| parse_and_verify_container_mutation_ack(h, a))
        .collect::<Result<_, _>>()?;
    let pairs: Vec<(&ContainerMutationPlanHead, &ContainerMutationAck)> =
        heads.iter().zip(acks.iter()).collect();
    persist_acknowledged_container_mutations_atomically(storage, &pairs, now_iso)?;
    let ancestor_ids: Vec<String> = heads.iter().map(|h| h.container_id.clone()).collect();
    for cid in &ancestor_ids {
        let _ = effects.evicted_container_ids.insert(cid.clone());
    }
    let recited = recite_pinned_descendants_best_effort(
        storage,
        client.as_sync_client_mut(),
        rng,
        organization_id,
        &ancestor_ids,
        ctx,
    )?;
    for cid in recited {
        let _ = effects.evicted_container_ids.insert(cid);
    }
    Ok(())
}
