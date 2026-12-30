//! Trust-boundary wrappers, ack persistence, and progress state for personal
//! and shared organization key rotation.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_core::canonical::{StringMap, StringSet};
use zeroize::Zeroizing;

use super::http::AdminHttpClient;
use super::personal_org_rotation::{PersonalOrgRotationActor, PersonalOrgRotationEffects};
use super::personal_org_rotation_trust::ResolvedRotationTrust;
use super::policy_history::VerifiedPrincipalHistorySummary;
use super::policy_mutations::{
    CurrentPrincipalPolicySnapshot, MemberEncryptionTarget, OrganizationAuthorityDescriptor,
    PrincipalHeadRef, PrincipalMemberEnvelope, SignedPrincipalPolicyOutput,
};
use crate::sync::SyncError;
use crate::sync::ids::{OrganizationId, PrincipalId, StateHash};
use crate::sync::mutations::{
    ContainerMutationAck, ContainerMutationContext, ContainerMutationPlanHead,
    ContainerRotationPlan, match_acknowledged_mutations_by_container_id, outdated_folder_above,
    persist_acknowledged_container_mutations_atomically, rebase_container_writer_projection,
    recite_pinned_descendants_best_effort,
};
use crate::sync::projections::deletion::ProvenDeletions;
use crate::sync::projections_wire::HeldProjectionCitations;

/// Host I/O ports shared across personal and shared organization rotation flows.
pub struct RotationPorts<
    'a,
    'c,
    S: ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: ?Sized,
    C: ?Sized,
> {
    /// Local client SQLite storage port.
    pub storage: &'a mut S,
    /// Authenticated admin HTTP client.
    pub client: &'a mut AdminHttpClient<'c, H, K>,
    /// Bulk symmetric/PQC crypto port.
    pub crypto: &'a C,
    /// Cryptographic RNG port.
    pub rng: &'a mut R,
    /// Held projection citations accumulated across queries in this pass.
    pub held: &'a mut HeldProjectionCitations,
}

impl<S, H, K, R, C> std::fmt::Debug for RotationPorts<'_, '_, S, H, K, R, C>
where
    S: ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: ?Sized,
    C: ?Sized,
{
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RotationPorts").finish_non_exhaustive()
    }
}

/// Shared caller context for personal and shared organization key rotation.
#[derive(Debug)]
pub struct OrgRotationContext<'a> {
    /// Authenticated signing and unwrap credentials.
    pub actor: &'a PersonalOrgRotationActor<'a>,
    /// Target organization identifier.
    pub organization_id: OrganizationId<'a>,
    /// Current Unix timestamp in milliseconds.
    pub now_ms: u64,
    /// Current UTC ISO-8601 timestamp.
    pub now_iso: &'a str,
}

/// Shared run state threaded through personal-org rotation orchestration.
pub(super) struct PersonalRotationRun<'a> {
    pub(super) actor: &'a PersonalOrgRotationActor<'a>,
    pub(super) trust: &'a mut ResolvedRotationTrust,
    pub(super) organization_id: OrganizationId<'a>,
    pub(super) now_iso: &'a str,
    pub(super) now_epoch_ms: i64,
    pub(super) effects: &'a mut PersonalOrgRotationEffects,
}

/// Target group and surrounding verified summaries for personal group rotation.
pub(super) struct GroupRotationTarget<'a> {
    pub(super) org_summary: &'a VerifiedPrincipalHistorySummary,
    pub(super) descriptor: &'a OrganizationAuthorityDescriptor,
    pub(super) admins_summary: &'a VerifiedPrincipalHistorySummary,
    pub(super) target_summary: &'a VerifiedPrincipalHistorySummary,
    pub(super) external_authority_head: Option<&'a PrincipalHeadRef>,
}

/// Mutable state updated while renewing returned ancestors.
pub(super) struct AncestorRenewalState<'a> {
    pub(super) proven: &'a mut ProvenDeletions,
    pub(super) served: &'a mut std::collections::BTreeMap<String, VerifiedRotationProjection>,
    pub(super) known_keks: &'a mut StringMap<Zeroizing<[u8; 32]>>,
    pub(super) evicted: &'a mut StringSet,
}

/// Inputs for signing rotated group and organization directory policies.
pub(super) struct SignRotatedPoliciesInput<'a> {
    pub(super) org_snap: &'a CurrentPrincipalPolicySnapshot,
    pub(super) admins_snap: &'a CurrentPrincipalPolicySnapshot,
    pub(super) target_snap: &'a CurrentPrincipalPolicySnapshot,
    pub(super) descriptor: &'a OrganizationAuthorityDescriptor,
    pub(super) external_authority: Option<&'a PrincipalHeadRef>,
    pub(super) target_member_targets: &'a [MemberEncryptionTarget],
    pub(super) admin_targets: &'a [MemberEncryptionTarget],
    pub(super) now_iso: &'a str,
}

/// Signed outputs produced when rotating a group policy and its directory successor.
pub(super) struct SignedRotatedPolicies {
    pub(super) rotated_head: PrincipalHeadRef,
    pub(super) rotated_group_sk: Option<Zeroizing<Vec<u8>>>,
    pub(super) next_enc_pk: String,
    pub(super) group_policy_req: SignedPolicyRequest,
    pub(super) org_policy_req: SignedPolicyRequest,
}

/// Container writer projection that has passed [`ContainerMutationContext::accept`]
/// or was freshly authored by local rekey planning / ancestor rebasing.
#[derive(Debug, Clone)]
#[repr(transparent)]
pub(super) struct VerifiedRotationProjection(Value);

impl VerifiedRotationProjection {
    pub(super) fn accept<S: StoragePort + ?Sized>(
        storage: &mut S,
        ctx: &ContainerMutationContext<'_>,
        raw: Value,
    ) -> Result<Self, SyncError> {
        ctx.accept(storage, &raw)?;
        Ok(Self(raw))
    }

    pub(super) fn from_rotation_plan(plan: &ContainerRotationPlan) -> Self {
        Self(plan.writer_projection.clone())
    }

    pub(super) fn rebased_on(&self, authored_paths: &[Self]) -> Self {
        let mut deepest = 0_usize;
        let mut winner: Option<Value> = None;
        for path in authored_paths {
            let depth = path.path_depth();
            if winner.as_ref().is_none_or(|_| depth > deepest)
                && let Some(next) = rebase_container_writer_projection(&self.0, path.as_value())
            {
                deepest = depth;
                winner = Some(next);
            }
        }
        winner.map_or_else(|| self.clone(), Self)
    }

    pub(super) fn outdated_above(&self) -> Option<Self> {
        outdated_folder_above(&self.0).map(Self)
    }

    pub(super) const fn as_value(&self) -> &Value {
        &self.0
    }

    pub(super) fn path_depth(&self) -> usize {
        self.0
            .get("path")
            .and_then(Value::as_array)
            .map_or(0, Vec::len)
    }

    #[cfg(test)]
    pub(super) const fn from_test_value(value: Value) -> Self {
        Self(value)
    }
}

/// Locally signed principal policy request JSON constructed from a
/// [`SignedPrincipalPolicyOutput`].
#[derive(Debug, Clone)]
#[repr(transparent)]
pub(super) struct SignedPolicyRequest(Value);

impl SignedPolicyRequest {
    pub(super) fn from_signed_output(output: &SignedPrincipalPolicyOutput) -> Self {
        Self(output.request_json.clone())
    }

    pub(super) const fn as_value(&self) -> &Value {
        &self.0
    }

    pub(super) fn set_container_mutations(&mut self, stage_id: Option<&str>, requests: &[Value]) {
        if let Some(gp_obj) = self.0.as_object_mut() {
            match stage_id {
                Some(sid) => {
                    let _ = gp_obj.insert(
                        "carriedRekeyStageId".to_owned(),
                        Value::String(sid.to_owned()),
                    );
                }
                None => {
                    let _ = gp_obj.remove("carriedRekeyStageId");
                }
            }
            let _ = gp_obj.insert(
                "containerMutations".to_owned(),
                Value::Array(requests.to_vec()),
            );
        }
    }

    #[cfg(test)]
    pub(super) const fn from_test_value(value: Value) -> Self {
        Self(value)
    }
}

/// Server response returned from a committed compound rotation submission.
#[derive(Debug, Clone)]
#[repr(transparent)]
pub(super) struct CommittedRotationResponse(Value);

impl CommittedRotationResponse {
    pub(super) const fn from_committed(value: Value) -> Self {
        Self(value)
    }

    pub(super) fn container_mutation_acks(&self) -> Result<&[Value], SyncError> {
        self.0
            .pointer("/groupPolicy/containerMutations")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .ok_or_else(|| {
                SyncError::protocol("personal org rotation commit omitted containerMutations acks")
            })
    }

    #[cfg(test)]
    pub(super) const fn from_test_value(value: Value) -> Self {
        Self(value)
    }
}

/// Parameters for loading and verifying one group's signed policy history.
pub(super) struct GroupSummaryRead<'a> {
    pub(super) organization_id: OrganizationId<'a>,
    pub(super) group_id: PrincipalId<'a>,
    pub(super) pinned_state_hash: Option<StateHash<'a>>,
    pub(super) external_authority: Option<&'a VerifiedPrincipalHistorySummary>,
    pub(super) now_iso: &'a str,
    pub(super) now_epoch_ms: i64,
}

/// Inputs for persisting acknowledged container rekeys and reciting descendants.
pub(super) struct CommittedAckContext<'a> {
    pub(super) organization_id: OrganizationId<'a>,
    pub(super) heads: &'a [ContainerMutationPlanHead],
    pub(super) response: &'a CommittedRotationResponse,
    pub(super) now_iso: &'a str,
}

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

pub(super) fn sorted_member_ids(
    target: &CurrentPrincipalPolicySnapshot,
    admins: &CurrentPrincipalPolicySnapshot,
) -> Vec<String> {
    let mut ids: Vec<String> = target
        .projection
        .iter()
        .chain(admins.projection.iter())
        .map(|m| m.user_id.clone())
        .collect();
    tearleads_core::canonical::sort_stable(&mut ids);
    ids.dedup();
    ids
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

pub(super) fn persist_committed_acks<S, H, K, R>(
    storage: &mut S,
    client: &mut AdminHttpClient<'_, H, K>,
    rng: &mut R,
    ctx: &ContainerMutationContext<'_>,
    committed: &CommittedAckContext<'_>,
    effects: &mut PersonalOrgRotationEffects,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    if committed.heads.is_empty() {
        return Ok(());
    }
    let ack_items = committed.response.container_mutation_acks()?;
    let acks: Vec<ContainerMutationAck> = match_acknowledged_mutations_by_container_id(
        committed.heads,
        ack_items,
        "personal org rotation commit",
    )?;
    let pairs: Vec<(&ContainerMutationPlanHead, &ContainerMutationAck)> =
        committed.heads.iter().zip(acks.iter()).collect();
    persist_acknowledged_container_mutations_atomically(storage, &pairs, committed.now_iso)?;
    let ancestor_ids: Vec<String> = committed
        .heads
        .iter()
        .map(|h| h.container_id.clone())
        .collect();
    for cid in &ancestor_ids {
        let _ = effects.evicted_container_ids.insert(cid.clone());
    }
    let recited = recite_pinned_descendants_best_effort(
        storage,
        client.as_sync_client_mut(),
        rng,
        committed.organization_id.as_str(),
        &ancestor_ids,
        ctx,
    )?;
    for cid in recited {
        let _ = effects.evicted_container_ids.insert(cid);
    }
    Ok(())
}
