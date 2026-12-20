//! Policy bundle response handling, signature verification, external-authority
//! chasing, and historical member-envelope target resolution for
//! [`super::step_policy_warmup::GroupPolicyWarmupStep`].

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::checkpoints::PrincipalPolicyCheckpoint;

use super::executor_peer_collect::collect_missing_policy_bundle_signer_users;
use super::executor_peer_warmup::{PeerChainWarmupStep, warm_pinned_root_signers_from_storage};
use super::executor_principal_signers::ReferencedGroupTarget;
use super::executor_principals::{
    StagedPolicyCheckpoint, build_external_authority_json, extract_bundle_external_authority_id,
    extract_projection_user_ids, group_epoch_id, unwrap_matching_member_envelope,
};
use super::mutations::author::GroupPrincipalPolicyRef;
use super::principal_sync::verify_principal_member_envelopes_response;
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response};
use super::step_policy_warmup::{
    BundleTargetKind, GroupPolicyWarmupStep, PendingChildPolicy, PolicyWarmupSubPhase,
    verify_group_bundle_core,
};
use super::step_self_keys::SelfKeyEpochRefreshStep;
use super::{SyncError, is_sha256_hex};

impl GroupPolicyWarmupStep {
    /// Reads the current policy of each group of `held`, the state the executor has.
    pub(super) fn for_outdated<P: StepPorts>(
        deps: &StepRuntimeDeps<'_, P>,
        held: Vec<ReferencedGroupTarget>,
    ) -> Self {
        let mut step = Self::for_targets(deps, held);
        step.skips_stored = true;
        for target in &step.targets {
            let _ = step.working_policies.remove(&target.head.principal_id);
        }
        step
    }

    #[inline(never)]
    pub(super) fn handle_policy_bundle_response<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        author_uid: &str,
        kind: BundleTargetKind,
        existing_cp: PrincipalPolicyCheckpoint,
        raw: Result<HttpResponse, PortError>,
        warmed_users: &BTreeSet<String>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let bundle = decode_step_json_response(raw)?;
        if bundle.get("unchanged").and_then(Value::as_bool) == Some(true) {
            return Err(SyncError::protocol(
                "server returned unchanged: true for an unconditional group policy request",
            ));
        }
        let mut missing = collect_missing_policy_bundle_signer_users(
            &bundle,
            deps.exec.signer_public_keys(),
            deps.exec.trusted_chain_histories(),
        );
        if !missing.is_empty() {
            warm_pinned_root_signers_from_storage(deps, &missing)?;
            missing = collect_missing_policy_bundle_signer_users(
                &bundle,
                deps.exec.signer_public_keys(),
                deps.exec.trusted_chain_histories(),
            );
        }
        let warmup = PeerChainWarmupStep::new(missing, warmed_users);
        if !warmup.is_empty() {
            self.sub = PolicyWarmupSubPhase::WarmBundlePeers {
                kind,
                existing_cp,
                bundle,
                warmup,
            };
            return Ok(None);
        }
        self.finish_bundle_verify(deps, author_uid, kind, existing_cp, bundle)
    }

    #[inline(never)]
    pub(super) fn finish_bundle_verify<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        author_uid: &str,
        kind: BundleTargetKind,
        existing_cp: PrincipalPolicyCheckpoint,
        bundle: Value,
    ) -> Result<Option<HttpRequest>, SyncError> {
        if !self.refreshed_self_keys
            && bundle_needs_self_key_refresh(&bundle, author_uid, &self.working_caller)
        {
            self.refreshed_self_keys = true;
            self.sub = PolicyWarmupSubPhase::RefreshSelfKeys {
                kind,
                existing_cp,
                bundle,
                refresh: Box::new(SelfKeyEpochRefreshStep::new()),
            };
            return Ok(None);
        }
        match kind {
            BundleTargetKind::ExternalAuthority {
                principal_id,
                organization_id,
            } => self.finish_external_authority_verify(
                deps,
                author_uid,
                principal_id,
                &organization_id,
                &existing_cp,
                &bundle,
            ),
            BundleTargetKind::Referenced(target) => {
                self.finish_referenced_group_verify(deps, author_uid, target, existing_cp, bundle)
            }
        }
    }

    fn finish_external_authority_verify<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        author_uid: &str,
        principal_id: String,
        organization_id: &str,
        existing_cp: &PrincipalPolicyCheckpoint,
        bundle: &Value,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let (ver_i64, head_state_hash, policy_ref) = verify_group_bundle_core(
            bundle,
            deps.exec,
            None,
            None,
            existing_cp,
            author_uid,
            &mut self.working_caller,
        )?;
        let ext_auth = build_external_authority_json(bundle, &principal_id)?;
        self.record_staged_group(
            &principal_id,
            organization_id,
            ver_i64,
            head_state_hash,
            policy_ref,
        );
        let _ = self.external_authorities.insert(principal_id, ext_auth);
        if let Some(child) = self.pending_child.take() {
            let _ = self
                .staged
                .authority_parents
                .insert(child.target.head.principal_id.clone(), child.ext_pid);
            return self.finish_referenced_group_verify(
                deps,
                author_uid,
                child.target,
                child.existing_cp,
                child.bundle,
            );
        }
        Ok(None)
    }

    fn finish_referenced_group_verify<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        author_uid: &str,
        target: ReferencedGroupTarget,
        existing_cp: PrincipalPolicyCheckpoint,
        bundle: Value,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let ext_auth = if let Some(parent_pid) = extract_bundle_external_authority_id(&bundle)? {
            if parent_pid == target.head.principal_id {
                return Err(SyncError::protocol(
                    "group policy cannot reference itself as externalAuthority",
                ));
            }
            if !self.external_authorities.contains_key(&parent_pid) {
                let org_id = target.organization_id.clone();
                self.pending_child = Some(Box::new(PendingChildPolicy {
                    target,
                    existing_cp,
                    bundle,
                    ext_pid: parent_pid.clone(),
                }));
                return Ok(Some(self.begin_group_fetch(
                    deps,
                    &parent_pid,
                    &org_id,
                    BundleTargetKind::ExternalAuthority {
                        principal_id: parent_pid.clone(),
                        organization_id: org_id.clone(),
                    },
                )?));
            }
            self.external_authorities.get(&parent_pid)
        } else {
            None
        };
        let (ver_i64, head_state_hash, policy_ref) = verify_group_bundle_core(
            &bundle,
            deps.exec,
            ext_auth,
            Some(&target.head),
            &existing_cp,
            author_uid,
            &mut self.working_caller,
        )?;
        self.finish_or_request_historical_envelopes(
            deps,
            author_uid,
            &bundle,
            VerifiedGroupPolicy {
                target,
                ver_i64,
                head_state_hash,
                policy_ref,
            },
        )
    }

    fn finish_or_request_historical_envelopes<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
        author_uid: &str,
        bundle: &Value,
        verified: VerifiedGroupPolicy,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let VerifiedGroupPolicy {
            target,
            ver_i64,
            head_state_hash,
            policy_ref,
        } = verified;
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
                    return Err(SyncError::protocol(
                        "member-envelopes requires epoch >= 1 and 64-char lowercase hex hashes",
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
                    head_state_hash,
                    policy_ref,
                    epoch_id,
                    enc_pk_b64,
                    expected_root,
                };
                return Ok(Some(req));
            }
        }
        self.record_staged_group(
            &target.head.principal_id,
            &target.organization_id,
            ver_i64,
            head_state_hash,
            policy_ref,
        );
        Ok(None)
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn handle_historical_envelopes_response(
        &mut self,
        author_uid: &str,
        target: ReferencedGroupTarget,
        ver_i64: i64,
        head_state_hash: String,
        policy_ref: GroupPrincipalPolicyRef,
        epoch_id: String,
        enc_pk_b64: String,
        expected_root: &str,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<(), SyncError> {
        let resp = decode_step_json_response(raw)?;
        verify_principal_member_envelopes_response(
            &resp,
            "group",
            &target.head.principal_id,
            target.head.key_epoch,
            &target.head.state_hash,
            expected_root,
        )?;
        let envs = resp
            .get("envelopes")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if let Some(sk) =
            unwrap_matching_member_envelope(&envs, author_uid, &enc_pk_b64, &self.working_caller)?
        {
            let _ = self
                .working_caller
                .group_secret_keys_by_epoch_id
                .insert(epoch_id, sk);
        } else if !self.refreshed_self_keys
            && envs
                .iter()
                .any(|e| e.get("userId").and_then(Value::as_str) == Some(author_uid))
        {
            self.refreshed_self_keys = true;
            self.sub = PolicyWarmupSubPhase::RefreshSelfKeysHistorical {
                target,
                ver_i64,
                head_state_hash,
                policy_ref,
                epoch_id,
                enc_pk_b64,
                envelopes: envs,
                refresh: Box::new(SelfKeyEpochRefreshStep::new()),
            };
            return Ok(());
        }
        self.record_staged_group(
            &target.head.principal_id,
            &target.organization_id,
            ver_i64,
            head_state_hash,
            policy_ref,
        );
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn step_refresh_historical<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        author_uid: &str,
        target: ReferencedGroupTarget,
        ver_i64: i64,
        head_state_hash: String,
        policy_ref: GroupPrincipalPolicyRef,
        epoch_id: String,
        enc_pk_b64: String,
        envelopes: Vec<Value>,
        mut refresh: Box<SelfKeyEpochRefreshStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match refresh.step(deps, incoming)? {
            SyncStepProgress::NeedHttp(req) => {
                self.sub = PolicyWarmupSubPhase::RefreshSelfKeysHistorical {
                    target,
                    ver_i64,
                    head_state_hash,
                    policy_ref,
                    epoch_id,
                    enc_pk_b64,
                    envelopes,
                    refresh,
                };
                Ok(Some(req))
            }
            SyncStepProgress::Done(_) => {
                self.sync_working_caller_user_keys(deps.exec);
                if let Some(sk) = unwrap_matching_member_envelope(
                    &envelopes,
                    author_uid,
                    &enc_pk_b64,
                    &self.working_caller,
                )? {
                    let _ = self
                        .working_caller
                        .group_secret_keys_by_epoch_id
                        .insert(epoch_id, sk);
                }
                self.record_staged_group(
                    &target.head.principal_id,
                    &target.organization_id,
                    ver_i64,
                    head_state_hash,
                    policy_ref,
                );
                Ok(None)
            }
        }
    }

    pub(super) fn record_staged_group(
        &mut self,
        principal_id: &str,
        organization_id: &str,
        ver_i64: i64,
        head_state_hash: String,
        policy_ref: GroupPrincipalPolicyRef,
    ) {
        self.staged.checkpoints.push(StagedPolicyCheckpoint {
            principal_id: principal_id.to_owned(),
            organization_id: organization_id.to_owned(),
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

struct VerifiedGroupPolicy {
    target: ReferencedGroupTarget,
    ver_i64: i64,
    head_state_hash: String,
    policy_ref: GroupPrincipalPolicyRef,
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

fn bundle_needs_self_key_refresh(
    bundle: &Value,
    author_uid: &str,
    caller: &super::mutations::wraps::CallerUnwrapKeys,
) -> bool {
    let Some(envs) = bundle.get("currentMemberEnvelopes").and_then(|v| {
        v.get("envelopes")
            .and_then(Value::as_array)
            .or_else(|| v.as_array())
    }) else {
        return false;
    };
    let mut has_self = false;
    for env in envs {
        if env.get("userId").and_then(Value::as_str) != Some(author_uid) {
            continue;
        }
        has_self = true;
        if let Some(fp) = env.get("memberKeyFingerprint").and_then(Value::as_str)
            && caller.user_secret_keys_by_fingerprint.contains_key(fp)
        {
            return false;
        }
    }
    has_self
}
