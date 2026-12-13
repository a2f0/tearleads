//! Resumable staged group principal policy warming sub-machine
//! (`GroupPolicyWarmupStep`) with on-demand peer chain warming for policy signers
//! and historical member-envelope ML-KEM unwrapping.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::{
    PrincipalPolicyCheckpoint, PrincipalPolicyPin, get_principal_policy_checkpoint,
};

use super::executor_peer_collect::collect_missing_policy_bundle_signer_users;
use super::executor_peer_warmup::PeerChainWarmupStep;
use super::executor_principal_signers::{
    ReferencedGroupTarget, collect_projection_group_refs, resolve_policy_signers_for_bundle,
};
use super::executor_principals::{
    StagedGroupPolicyWarmup, StagedPolicyCheckpoint, extract_projection_user_ids, group_epoch_id,
    parse_verified_group_policy_ref, policy_satisfies_target, unwrap_current_group_kem_key,
    unwrap_matching_member_envelope,
};
use super::mutations::author::GroupPrincipalPolicyRef;
use super::mutations::wraps::CallerUnwrapKeys;
use super::principal_sync::{
    verify_principal_member_envelopes_response, verify_principal_policy_bundle_json,
};
use super::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};
use super::{SyncError, is_sha256_hex, validate_path_segment};

enum PolicyWarmupSubPhase {
    NextTarget,
    AwaitPolicyBundle {
        target: ReferencedGroupTarget,
        existing_cp: PrincipalPolicyCheckpoint,
    },
    WarmBundlePeers {
        target: ReferencedGroupTarget,
        existing_cp: PrincipalPolicyCheckpoint,
        bundle: Value,
        warmup: PeerChainWarmupStep,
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
}

/// Resumable sub-machine staging verified group principal policies cited by a
/// projection without mutating SQLite checkpoints until the citing projection verifies.
pub(super) struct GroupPolicyWarmupStep {
    targets: VecDeque<ReferencedGroupTarget>,
    seen: BTreeSet<(String, u64, String)>,
    working_policies: BTreeMap<String, GroupPrincipalPolicyRef>,
    working_caller: CallerUnwrapKeys,
    staged: StagedGroupPolicyWarmup,
    sub: PolicyWarmupSubPhase,
}

impl fmt::Debug for GroupPolicyWarmupStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GroupPolicyWarmupStep")
            .field("remaining_targets", &self.targets.len())
            .finish_non_exhaustive()
    }
}

impl GroupPolicyWarmupStep {
    #[must_use]
    pub(super) fn for_projection<P: StepPorts>(
        deps: &StepRuntimeDeps<'_, P>,
        projection: &Value,
    ) -> Self {
        let mut targets = Vec::new();
        collect_projection_group_refs(projection, &mut targets);
        Self {
            targets: targets.into_iter().collect(),
            seen: BTreeSet::new(),
            working_policies: deps.exec.group_policies().clone(),
            working_caller: deps.exec.caller_keys().clone(),
            staged: StagedGroupPolicyWarmup::default(),
            sub: PolicyWarmupSubPhase::NextTarget,
        }
    }

    #[inline(never)]
    pub(super) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<SyncStepProgress<StagedGroupPolicyWarmup>, SyncError> {
        let author_uid = deps.exec.author().signer_user_id.clone();
        loop {
            match std::mem::replace(&mut self.sub, PolicyWarmupSubPhase::NextTarget) {
                PolicyWarmupSubPhase::NextTarget => {
                    let Some(target) = self.targets.pop_front() else {
                        return Ok(SyncStepProgress::Done(self.finalize_staged(deps)));
                    };
                    if let Some(req) = self.start_next_target(deps, &author_uid, target)? {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                PolicyWarmupSubPhase::AwaitPolicyBundle {
                    target,
                    existing_cp,
                } => {
                    let raw = require_incoming_response(incoming.take(), "group_policy_bundle")?;
                    if let Some(req) = self.handle_policy_bundle_response(
                        deps,
                        &author_uid,
                        target,
                        existing_cp,
                        raw,
                        warmed_users,
                    )? {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                PolicyWarmupSubPhase::WarmBundlePeers {
                    target,
                    existing_cp,
                    bundle,
                    mut warmup,
                } => match warmup.step(deps, incoming.take(), warmed_users)? {
                    SyncStepProgress::NeedHttp(req) => {
                        self.sub = PolicyWarmupSubPhase::WarmBundlePeers {
                            target,
                            existing_cp,
                            bundle,
                            warmup,
                        };
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                    SyncStepProgress::Done(()) => {
                        if let Some(req) = self.finish_bundle_verify(
                            deps,
                            &author_uid,
                            target,
                            &existing_cp,
                            &bundle,
                        )? {
                            return Ok(SyncStepProgress::NeedHttp(req));
                        }
                    }
                },
                PolicyWarmupSubPhase::AwaitHistoricalEnvelopes {
                    target,
                    ver_i64,
                    head_state_hash,
                    policy_ref,
                    epoch_id,
                    enc_pk_b64,
                    expected_root,
                } => {
                    let raw =
                        require_incoming_response(incoming.take(), "group_historical_envelopes")?;
                    let resp = decode_step_json_response(raw)?;
                    verify_principal_member_envelopes_response(
                        &resp,
                        "group",
                        &target.head.principal_id,
                        target.head.key_epoch,
                        &target.head.state_hash,
                        &expected_root,
                    )?;
                    if let Some(envs) = resp.get("envelopes").and_then(Value::as_array)
                        && let Some(sk) = unwrap_matching_member_envelope(
                            envs,
                            &author_uid,
                            &enc_pk_b64,
                            &self.working_caller,
                        )?
                    {
                        let _ = self
                            .working_caller
                            .group_secret_keys_by_epoch_id
                            .insert(epoch_id, sk);
                    }
                    self.record_staged(&target, ver_i64, head_state_hash, policy_ref);
                }
            }
        }
    }

    fn finalize_staged<P: StepPorts>(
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

    fn start_next_target<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        author_uid: &str,
        target: ReferencedGroupTarget,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let dedup = (
            target.head.principal_id.clone(),
            target.head.version,
            target.head.state_hash.clone(),
        );
        if !self.seen.insert(dedup)
            || policy_satisfies_target(
                &self.working_policies,
                &self.working_caller,
                &target.head,
                author_uid,
            )
        {
            return Ok(None);
        }
        let pid = &target.head.principal_id;
        validate_path_segment(pid, "principalId")?;
        let existing_cp = match get_principal_policy_checkpoint(deps.storage, "group", pid)? {
            Some(cp) => {
                if cp.organization_id != target.organization_id {
                    return Err(RepoError::OwnershipMismatch {
                        scope: format!("principal_policy:group/{pid}"),
                        expected_org: cp.organization_id,
                        actual_org: target.organization_id.clone(),
                    }
                    .into());
                }
                cp
            }
            None => PrincipalPolicyCheckpoint {
                principal_type: "group".to_owned(),
                principal_id: pid.clone(),
                organization_id: target.organization_id.clone(),
                pin: PrincipalPolicyPin::OwnerOnly,
            },
        };
        let req = deps.env.build_json_request(
            HttpMethod::Get,
            &format!("/principals/group/{pid}/policy"),
            None,
            true,
        )?;
        self.sub = PolicyWarmupSubPhase::AwaitPolicyBundle {
            target,
            existing_cp,
        };
        Ok(Some(req))
    }

    fn handle_policy_bundle_response<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
        author_uid: &str,
        target: ReferencedGroupTarget,
        existing_cp: PrincipalPolicyCheckpoint,
        raw: Result<HttpResponse, PortError>,
        warmed_users: &BTreeSet<String>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let bundle = decode_step_json_response(raw)?;
        if bundle.get("unchanged").and_then(Value::as_bool) == Some(true) {
            return Err(SyncError::Protocol(
                "server returned unchanged: true for an unconditional group policy request"
                    .to_owned(),
            ));
        }
        let missing = collect_missing_policy_bundle_signer_users(
            &bundle,
            deps.exec.signer_public_keys(),
            deps.exec.trusted_chain_histories(),
        );
        let warmup = PeerChainWarmupStep::new(missing, warmed_users);
        if !warmup.is_empty() {
            self.sub = PolicyWarmupSubPhase::WarmBundlePeers {
                target,
                existing_cp,
                bundle,
                warmup,
            };
            return Ok(None);
        }
        self.finish_bundle_verify(deps, author_uid, target, &existing_cp, &bundle)
    }

    #[inline(never)]
    fn finish_bundle_verify<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
        author_uid: &str,
        target: ReferencedGroupTarget,
        existing_cp: &PrincipalPolicyCheckpoint,
        bundle: &Value,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let signers = resolve_policy_signers_for_bundle(
            bundle,
            deps.exec.signer_public_keys(),
            deps.exec.trusted_chain_histories(),
        )?;
        let head = verify_principal_policy_bundle_json(
            bundle,
            &signers,
            None,
            Some(&target.head),
            existing_cp,
        )?;
        let ver_i64 = i64::try_from(head.version)
            .map_err(|_| SyncError::Protocol("principal policy version exceeds i64".to_owned()))?;
        let policy_ref = parse_verified_group_policy_ref(bundle, &head.principal_id)?;
        unwrap_current_group_kem_key(bundle, &policy_ref, author_uid, &mut self.working_caller)?;

        if target.head.state_hash != policy_ref.state_hash
            || target.head.key_epoch != policy_ref.key_epoch
        {
            let epoch_id = group_epoch_id(
                &target.head.principal_id,
                target.head.key_epoch,
                &target.head.state_hash,
            );
            if !self
                .working_caller
                .group_secret_keys_by_epoch_id
                .contains_key(&epoch_id)
                && let Some((expected_root, enc_pk_b64)) =
                    find_historical_envelope_target(bundle, &target.head.state_hash, author_uid)
            {
                if target.head.key_epoch < 1
                    || !is_sha256_hex(&target.head.state_hash)
                    || !is_sha256_hex(&expected_root)
                {
                    return Err(SyncError::Protocol(
                        "member-envelopes requires epoch >= 1 and 64-char lowercase hex hashes"
                            .to_owned(),
                    ));
                }
                let path = format!(
                    "/principals/group/{}/policy/member-envelopes?stateHash={}",
                    target.head.principal_id, target.head.state_hash
                );
                let req = deps
                    .env
                    .build_json_request(HttpMethod::Get, &path, None, true)?;
                self.sub = PolicyWarmupSubPhase::AwaitHistoricalEnvelopes {
                    target,
                    ver_i64,
                    head_state_hash: head.state_hash,
                    policy_ref,
                    epoch_id,
                    enc_pk_b64,
                    expected_root,
                };
                return Ok(Some(req));
            }
        }
        self.record_staged(&target, ver_i64, head.state_hash, policy_ref);
        Ok(None)
    }

    fn record_staged(
        &mut self,
        target: &ReferencedGroupTarget,
        ver_i64: i64,
        head_state_hash: String,
        policy_ref: GroupPrincipalPolicyRef,
    ) {
        self.staged.checkpoints.push(StagedPolicyCheckpoint {
            principal_id: target.head.principal_id.clone(),
            organization_id: target.organization_id.clone(),
            version: ver_i64,
            state_hash: head_state_hash,
        });
        let _ = self
            .working_policies
            .insert(policy_ref.principal_id.clone(), policy_ref.clone());
        let _ = self
            .staged
            .policies
            .insert(policy_ref.principal_id.clone(), policy_ref);
    }
}

fn find_historical_envelope_target(
    bundle: &Value,
    state_hash: &str,
    author_uid: &str,
) -> Option<(String, String)> {
    let entry = bundle
        .get("previousStates")
        .and_then(Value::as_array)?
        .iter()
        .find(|e| {
            e.get("state")
                .and_then(|s| s.get("stateHash"))
                .and_then(Value::as_str)
                == Some(state_hash)
        })?;
    if !extract_projection_user_ids(entry.get("projection"))
        .iter()
        .any(|u| u == author_uid)
    {
        return None;
    }
    let st = entry.get("state")?;
    let root = st.get("memberEnvelopesRoot").and_then(Value::as_str)?;
    let enc_pk = st.get("encapsulationPublicKey").and_then(Value::as_str)?;
    Some((root.to_owned(), enc_pk.to_owned()))
}
