//! Resumable staged group principal policy warming sub-machine
//! (`GroupPolicyWarmupStep`) with on-demand peer chain warming for policy signers
//! and historical member-envelope ML-KEM unwrapping.

use std::collections::VecDeque;
use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::{
    PrincipalPolicyCheckpoint, PrincipalPolicyPin, get_principal_policy_checkpoint,
};
use tearleads_client::repos::principal_policy::get_current_principal_policy_bundle;
use tearleads_core::canonical::{StringMap, StringSet};

use super::executor::DefaultSyncLaneExecutor;
use super::executor_peer_warmup::PeerChainWarmupStep;
use super::executor_principal_signers::{ReferencedGroupTarget, collect_projection_group_refs};
use super::executor_principals::{
    StagedGroupPolicyWarmup, extract_projection_user_ids, group_epoch_id,
    parse_verified_group_policy_ref, policy_satisfies_target, unwrap_current_group_kem_key,
};
use super::group_owners::{GroupClaims, GroupOwner, owner_of};
use super::held_people::HeldPeople;
use super::mutations::author::GroupPrincipalPolicyRef;
use super::mutations::wraps::CallerUnwrapKeys;
use super::organization_admins::{OrganizationAdmins, OrganizationDirectory};
use super::principal_sync::{
    ExpectedPrincipalHead, PrincipalPolicySignerKey, verify_principal_policy_bundle_json,
};
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress, require_incoming_response};
use super::step_policy_warmup_authority::OrganizationAuthority;
use super::step_policy_warmup_founders::FounderReads;
use super::step_policy_warmup_pages::PolicyRead;
use super::step_self_keys::SelfKeyEpochRefreshStep;
use super::{SyncError, validate_path_segment};

pub(super) struct PendingChildPolicy {
    pub(super) target: ReferencedGroupTarget,
    pub(super) existing_cp: PrincipalPolicyCheckpoint,
    pub(super) bundle: Value,
}

pub(super) enum BundleTargetKind {
    Referenced(ReferencedGroupTarget),
    /// The organization's policy, which names its Admins group.
    Organization {
        organization_id: String,
    },
    Admins {
        directory: OrganizationDirectory,
        organization_id: String,
    },
}

pub(super) enum PolicyWarmupSubPhase {
    NextTarget,
    AwaitPolicyBundle(Box<PolicyRead>),
    WarmBundlePeers {
        kind: BundleTargetKind,
        existing_cp: PrincipalPolicyCheckpoint,
        bundle: Value,
        warmup: PeerChainWarmupStep,
    },
    RefreshSelfKeys {
        kind: BundleTargetKind,
        existing_cp: PrincipalPolicyCheckpoint,
        bundle: Value,
        refresh: Box<SelfKeyEpochRefreshStep>,
    },
    AwaitHistoricalEnvelopes {
        target: ReferencedGroupTarget,
        ver_i64: i64,
        head_state_hash: String,
        policy_ref: GroupPrincipalPolicyRef,
        epoch_id: String,
        enc_pk_b64: String,
        expected_root: String,
    },
    RefreshSelfKeysHistorical {
        target: ReferencedGroupTarget,
        ver_i64: i64,
        head_state_hash: String,
        policy_ref: GroupPrincipalPolicyRef,
        epoch_id: String,
        enc_pk_b64: String,
        envelopes: Vec<Value>,
        refresh: Box<SelfKeyEpochRefreshStep>,
    },
}

/// Resumable sub-machine staging verified group principal policies cited by a
/// projection without mutating SQLite checkpoints until the citing projection verifies.
pub(super) struct GroupPolicyWarmupStep {
    pub(super) targets: VecDeque<ReferencedGroupTarget>,
    claims: GroupClaims,
    seen: StringSet,
    pub(super) working_policies: tearleads_core::canonical::StringMap<GroupPrincipalPolicyRef>,
    pub(super) working_caller: CallerUnwrapKeys,
    /// By organization.
    pub(super) authorities: StringMap<OrganizationAuthority>,
    pub(super) authority_restarts: u8,
    pub(super) founder_reads: FounderReads,
    /// The organization and the ID of the policy that is being verified.
    pub(super) checking: Option<(String, String)>,
    pub(super) pending_child: Option<Box<PendingChildPolicy>>,
    /// People who were read for the folder that cites the policies, and are not stored.
    pub(super) held: HeldPeople,
    /// The policies that took many answers to read and are not verified yet.
    pub(super) long_reads: StringSet,
    pub(super) stores_all: bool,
    pub(super) staged: StagedGroupPolicyWarmup,
    pub(super) refreshed_self_keys: bool,
    /// Group IDs whose policies must be fetched from the server even if a stored bundle exists.
    pub(super) force_refresh_ids: StringSet,
    pub(super) sub: PolicyWarmupSubPhase,
}

impl fmt::Debug for GroupPolicyWarmupStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GroupPolicyWarmupStep")
            .field("remaining_targets", &self.targets.len())
            .finish_non_exhaustive()
    }
}

#[inline(never)]
pub(super) fn verify_group_bundle_core(
    bundle: &Value,
    signers: &[PrincipalPolicySignerKey],
    admins: Option<&OrganizationAdmins>,
    expected_head: Option<&ExpectedPrincipalHead>,
    existing_cp: &PrincipalPolicyCheckpoint,
    author_uid: &str,
    working_caller: &mut CallerUnwrapKeys,
) -> Result<(i64, String, GroupPrincipalPolicyRef), SyncError> {
    let head =
        verify_principal_policy_bundle_json(bundle, signers, admins, expected_head, existing_cp)?;
    let ver_i64 = i64::try_from(head.version)
        .map_err(|_| SyncError::protocol("principal policy version exceeds i64"))?;
    let policy_ref = parse_verified_group_policy_ref(bundle, &head.principal_id)?;
    unwrap_current_group_kem_key(bundle, &policy_ref, author_uid, working_caller)?;
    Ok((ver_i64, head.state_hash, policy_ref))
}

impl GroupPolicyWarmupStep {
    #[cfg(test)]
    #[must_use]
    pub(super) fn for_projection<P: StepPorts>(
        deps: &StepRuntimeDeps<'_, P>,
        projection: &Value,
    ) -> Self {
        Self::for_projections(deps, &[projection])
    }

    pub(super) fn for_projections<P: StepPorts>(
        deps: &StepRuntimeDeps<'_, P>,
        projections: &[&Value],
    ) -> Self {
        let mut targets = Vec::new();
        for projection in projections {
            collect_projection_group_refs(projection, &mut targets);
        }
        Self::for_targets(deps, targets)
    }

    pub(super) fn for_targets<P: StepPorts>(
        deps: &StepRuntimeDeps<'_, P>,
        targets: Vec<ReferencedGroupTarget>,
    ) -> Self {
        Self {
            claims: GroupClaims::of(&targets),
            targets: targets.into_iter().collect(),
            seen: StringSet::new(),
            working_policies: deps.exec.group_policies().clone(),
            working_caller: deps.exec.caller_keys().clone(),
            authorities: StringMap::new(),
            authority_restarts: 0,
            founder_reads: FounderReads::default(),
            checking: None,
            pending_child: None,
            held: HeldPeople::default(),
            long_reads: StringSet::new(),
            stores_all: false,
            staged: StagedGroupPolicyWarmup::default(),
            refreshed_self_keys: false,
            force_refresh_ids: StringSet::new(),
            sub: PolicyWarmupSubPhase::NextTarget,
        }
    }

    #[inline(never)]
    pub(super) fn advance<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
    ) -> Result<SyncStepProgress<StagedGroupPolicyWarmup>, SyncError> {
        let author_uid = deps.exec.author().signer_user_id.clone();
        loop {
            match std::mem::replace(&mut self.sub, PolicyWarmupSubPhase::NextTarget) {
                PolicyWarmupSubPhase::NextTarget => {
                    let Some(target) = self.targets.pop_front() else {
                        return self.ask_next_founder(deps);
                    };
                    if let Some(req) = self.start_next_target(deps, &author_uid, target)? {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                PolicyWarmupSubPhase::AwaitPolicyBundle(read) => {
                    let raw = require_incoming_response(incoming.take(), "group_policy_bundle")?;
                    if let Some(req) = self.handle_policy_bundle_response(
                        deps,
                        &author_uid,
                        read,
                        raw,
                        warmed_users,
                    )? {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                PolicyWarmupSubPhase::WarmBundlePeers {
                    kind,
                    existing_cp,
                    bundle,
                    mut warmup,
                } => match warmup
                    .step(deps, incoming.take(), warmed_users)
                    .inspect_err(|_| self.checking = Some(kind.policy()))?
                {
                    SyncStepProgress::NeedHttp(req) => {
                        self.sub = PolicyWarmupSubPhase::WarmBundlePeers {
                            kind,
                            existing_cp,
                            bundle,
                            warmup,
                        };
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                    SyncStepProgress::Done(()) => {
                        self.staged.policy_signers.extend(warmup.take_held());
                        if let Some(req) =
                            self.finish_bundle_verify(deps, &author_uid, kind, existing_cp, bundle)?
                        {
                            return Ok(SyncStepProgress::NeedHttp(req));
                        }
                    }
                },
                PolicyWarmupSubPhase::RefreshSelfKeys {
                    kind,
                    existing_cp,
                    bundle,
                    mut refresh,
                } => match refresh.step(deps, incoming.take())? {
                    SyncStepProgress::NeedHttp(req) => {
                        self.sub = PolicyWarmupSubPhase::RefreshSelfKeys {
                            kind,
                            existing_cp,
                            bundle,
                            refresh,
                        };
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                    SyncStepProgress::Done(_) => {
                        self.sync_working_caller_user_keys(deps.exec);
                        if let Some(req) =
                            self.finish_bundle_verify(deps, &author_uid, kind, existing_cp, bundle)?
                        {
                            return Ok(SyncStepProgress::NeedHttp(req));
                        }
                    }
                },
                other => {
                    if let Some(req) =
                        self.step_historical_subphase(deps, &author_uid, other, incoming.take())?
                    {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
            }
        }
    }

    fn step_historical_subphase<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        author_uid: &str,
        phase: PolicyWarmupSubPhase,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match phase {
            PolicyWarmupSubPhase::AwaitHistoricalEnvelopes {
                target,
                ver_i64,
                head_state_hash,
                policy_ref,
                epoch_id,
                enc_pk_b64,
                expected_root,
            } => {
                let raw = require_incoming_response(incoming, "group_historical_envelopes")?;
                self.handle_historical_envelopes_response(
                    author_uid,
                    target,
                    ver_i64,
                    head_state_hash,
                    policy_ref,
                    epoch_id,
                    enc_pk_b64,
                    &expected_root,
                    raw,
                )?;
                Ok(None)
            }
            PolicyWarmupSubPhase::RefreshSelfKeysHistorical {
                target,
                ver_i64,
                head_state_hash,
                policy_ref,
                epoch_id,
                enc_pk_b64,
                envelopes,
                refresh,
            } => self.step_refresh_historical(
                deps,
                author_uid,
                target,
                ver_i64,
                head_state_hash,
                policy_ref,
                epoch_id,
                enc_pk_b64,
                envelopes,
                refresh,
                incoming,
            ),
            _ => Ok(None),
        }
    }

    pub(super) fn sync_working_caller_user_keys(&mut self, exec: &DefaultSyncLaneExecutor) {
        for (fp, sk) in &exec.caller_keys().user_secret_keys_by_fingerprint {
            if !self
                .working_caller
                .user_secret_keys_by_fingerprint
                .contains_key(fp)
            {
                let _ = self
                    .working_caller
                    .user_secret_keys_by_fingerprint
                    .insert(fp.clone(), sk.clone());
            }
        }
    }

    pub(super) fn finalize_staged<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
    ) -> StagedGroupPolicyWarmup {
        for (epoch_id, secret) in &self.working_caller.group_secret_keys_by_epoch_id {
            if !deps
                .exec
                .caller_keys()
                .group_secret_keys_by_epoch_id
                .contains_key(epoch_id)
            {
                let _ = self
                    .staged
                    .group_secret_keys_by_epoch_id
                    .insert(epoch_id.clone(), secret.clone());
            }
        }
        std::mem::take(&mut self.staged)
    }

    pub(super) fn load_checkpoint<P: StepPorts>(
        deps: &mut StepRuntimeDeps<'_, P>,
        principal_type: &str,
        pid: &str,
        org_id: &str,
    ) -> Result<PrincipalPolicyCheckpoint, SyncError> {
        validate_path_segment(pid, "principalId")?;
        match get_principal_policy_checkpoint(deps.storage, principal_type, pid)? {
            Some(cp) if cp.organization_id != org_id => Err(RepoError::OwnershipMismatch {
                scope: format!("principal_policy:{principal_type}/{pid}"),
                expected_org: cp.organization_id,
                actual_org: org_id.to_owned(),
            }
            .into()),
            Some(cp) => Ok(cp),
            None => Ok(PrincipalPolicyCheckpoint {
                principal_type: principal_type.to_owned(),
                principal_id: pid.to_owned(),
                organization_id: org_id.to_owned(),
                pin: PrincipalPolicyPin::OwnerOnly,
            }),
        }
    }

    fn start_next_target<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        author_uid: &str,
        target: ReferencedGroupTarget,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let dedup = format!(
            "{}\0{}\0{}\0{}",
            target.organization_id,
            target.head.principal_id,
            target.head.version,
            target.head.state_hash
        );
        if !self.seen.insert(dedup) {
            return Ok(None);
        }
        let usable = match owner_of(deps.storage, &self.staged, &self.claims, &target)? {
            GroupOwner::Other => return Ok(None),
            GroupOwner::Unknown => false,
            GroupOwner::Same => policy_satisfies_target(
                &self.working_policies,
                &self.working_caller,
                &target.head,
                author_uid,
                &self.held,
            ),
        };
        if usable {
            return Ok(None);
        }
        let (pid, hash) = (&target.head.principal_id, &target.head.state_hash);
        let org_id = &target.organization_id;
        if !self.force_refresh_ids.contains(pid)
            && let Some(local_bundle) = Self::try_load_local_group_bundle(deps, pid, hash)?
        {
            let existing_cp = Self::load_checkpoint(deps, "group", pid, org_id)?;
            if let Ok(signers) = self.resolve_policy_signers(deps.exec, org_id, &local_bundle)
                && let Ok((ver_i64, head_state_hash, policy_ref)) = verify_group_bundle_core(
                    &local_bundle,
                    &signers,
                    None,
                    Some(&target.head),
                    &existing_cp,
                    author_uid,
                    &mut self.working_caller,
                )
                && self
                    .check_policy_signer_identities(org_id, &local_bundle, None)
                    .is_ok()
                && (policy_ref.key_epoch == target.head.key_epoch
                    || !extract_projection_user_ids(local_bundle.get("currentProjection"))
                        .iter()
                        .any(|uid| uid == author_uid)
                    || self
                        .working_caller
                        .group_secret_keys_by_epoch_id
                        .contains_key(&group_epoch_id(pid, target.head.key_epoch, hash)))
            {
                self.record_policy_signers("group", org_id, pid, &local_bundle);
                self.record_staged_group(pid, org_id, ver_i64, head_state_hash, policy_ref)?;
                return Ok(None);
            }
        }
        self.fetch_authority(deps, BundleTargetKind::Referenced(target))
            .map(Some)
    }

    fn try_load_local_group_bundle<P: StepPorts>(
        deps: &mut StepRuntimeDeps<'_, P>,
        pid: &str,
        expected_state_hash: &str,
    ) -> Result<Option<Value>, SyncError> {
        let Some(stored) = get_current_principal_policy_bundle(deps.storage, "group", pid)?
            .filter(|stored| stored.state_hash == expected_state_hash)
        else {
            return Ok(None);
        };
        let parse = |raw: &str| serde_json::from_str::<Value>(raw).ok();
        let (Some(cur_st), Some(cur_pay), Some(cur_proj), Some(cur_gr), Some(cur_env), Some(prev)) = (
            parse(&stored.current_state_json),
            parse(&stored.current_payload_json),
            parse(&stored.current_projection_json),
            parse(&stored.current_grants_json),
            parse(&stored.current_member_envelopes_json),
            parse(&stored.previous_states_json),
        ) else {
            return Ok(None);
        };
        Ok(Some(crate::json_obj! {
            "principalType": "group",
            "principalId": pid,
            "currentState": cur_st,
            "currentPayload": cur_pay,
            "currentProjection": cur_proj,
            "currentGrants": cur_gr,
            "currentMemberEnvelopes": cur_env,
            "previousStates": prev,
        }))
    }
}
