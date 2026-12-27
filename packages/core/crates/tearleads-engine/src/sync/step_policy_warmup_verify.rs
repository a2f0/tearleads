//! Policy bundle response handling, signature verification, and historical
//! member-envelope target resolution for
//! [`super::step_policy_warmup::GroupPolicyWarmupStep`].

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::checkpoints::PrincipalPolicyCheckpoint;
use tearleads_core::canonical::StringSet;

use super::executor_peer_collect::collect_missing_policy_bundle_signer_users;
use super::executor_peer_warmup::{PeerChainWarmupStep, warm_pinned_root_signers_from_storage};
use super::executor_principal_signers::ReferencedGroupTarget;
use super::executor_principals::{
    StagedPolicyCheckpoint, extract_projection_user_ids, group_epoch_id,
    unwrap_matching_member_envelope,
};
use super::mutations::author::GroupPrincipalPolicyRef;
use super::organization_admins::{CitedAuthority, unauthorized};
use super::principal_sync::verify_principal_member_envelopes_response;
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response};
use super::step_policy_warmup::{
    BundleTargetKind, GroupPolicyWarmupStep, PendingChildPolicy, PolicyWarmupSubPhase,
    verify_group_bundle_core,
};
use super::step_policy_warmup_authority::OrganizationAuthority;
use super::step_policy_warmup_pages::{PolicyPage, PolicyRead};
use super::step_self_keys::SelfKeyEpochRefreshStep;
use super::{SyncError, is_sha256_hex};

impl GroupPolicyWarmupStep {
    /// Reads the current policy of each group of `outdated` (forcing a refresh
    /// even if cached), plus any group in `referenced` that the executor does
    /// not yet satisfy (including missing `member_identities` for held signers).
    pub(super) fn for_outdated<P: StepPorts>(
        deps: &StepRuntimeDeps<'_, P>,
        outdated: Vec<ReferencedGroupTarget>,
        referenced: Vec<ReferencedGroupTarget>,
    ) -> Self {
        let force_ids: Vec<String> = outdated
            .iter()
            .map(|target| target.head.principal_id.clone())
            .collect();
        let mut targets = outdated;
        targets.extend(referenced);
        let mut step = Self::for_targets(deps, targets);
        step.force_refresh_ids = force_ids.iter().cloned().collect();
        for id in force_ids {
            let _ = step.working_policies.remove(&id);
        }
        step
    }

    #[inline(never)]
    pub(super) fn handle_policy_bundle_response<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        author_uid: &str,
        read: Box<PolicyRead>,
        raw: Result<HttpResponse, PortError>,
        warmed_users: &StringSet,
    ) -> Result<Option<HttpRequest>, SyncError> {
        self.checking = None;
        let page = decode_step_json_response(raw)?;
        if page.get("unchanged").and_then(Value::as_bool) == Some(true) {
            return Err(SyncError::protocol(
                "server returned unchanged: true for an unconditional group policy request",
            ));
        }
        let (read, bundle) = match read.add(deps.storage, page)? {
            PolicyPage::More(read, path) => {
                return self.ask_for_policy(deps, read, &path).map(Some);
            }
            PolicyPage::Whole(read, bundle) => (read, bundle),
        };
        self.note_length(&read);
        let PolicyRead {
            kind, existing_cp, ..
        } = *read;
        let org_id = kind.policy().0;
        let collect_missing =
            |held: &super::held_people::HeldPeople,
             policy_signers: &super::held_people::HeldPeople,
             exec: &super::executor::DefaultSyncLaneExecutor| {
                let base_signers = exec.signers_for_org(Some(&org_id));
                let signers = held.signers_for_org(Some(&org_id), &base_signers);
                let signers = policy_signers.signers_for_org(Some(&org_id), &signers);
                let base_histories = exec.chain_histories_for_org(Some(&org_id));
                let histories = held.histories_for_org(Some(&org_id), &base_histories);
                let histories = policy_signers.histories_for_org(Some(&org_id), &histories);
                let mut users =
                    collect_missing_policy_bundle_signer_users(&bundle, &signers, &histories);
                users.retain(|uid| {
                    !held.contains_in(Some(&org_id), uid)
                        && !policy_signers.contains_in(Some(&org_id), uid)
                });
                users
            };
        let mut missing = collect_missing(&self.held, &self.staged.policy_signers, deps.exec);
        if !missing.is_empty() {
            warm_pinned_root_signers_from_storage(deps, Some(&org_id), &missing)?;
            missing = collect_missing(&self.held, &self.staged.policy_signers, deps.exec);
        }
        let warmup = PeerChainWarmupStep::new_in(Some(&org_id), missing, warmed_users).holding();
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
            && !matches!(kind, BundleTargetKind::Organization { .. })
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
            BundleTargetKind::Organization { organization_id } => self.finish_organization_verify(
                deps,
                author_uid,
                organization_id,
                &existing_cp,
                &bundle,
            ),
            BundleTargetKind::Admins {
                directory,
                organization_id,
            } => self.finish_admins_verify(
                deps,
                author_uid,
                directory,
                organization_id,
                &existing_cp,
                &bundle,
            ),
            BundleTargetKind::Referenced(target) => {
                self.finish_referenced_group_verify(deps, author_uid, target, existing_cp, bundle)
            }
        }
    }

    pub(super) fn finish_referenced_group_verify<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        author_uid: &str,
        target: ReferencedGroupTarget,
        existing_cp: PrincipalPolicyCheckpoint,
        bundle: Value,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let group_id = &target.head.principal_id;
        self.checking = Some((target.organization_id.clone(), group_id.clone()));
        let cited = CitedAuthority::of(group_id, &bundle)?;
        if let Some(cited) = &cited
            && let Some(missing) = self.missing_authority(&target, cited, &bundle)?
        {
            self.pending_child = Some(Box::new(PendingChildPolicy {
                target,
                existing_cp,
                bundle,
            }));
            return self.fetch_authority(deps, missing).map(Some);
        }
        let admins = match self.authorities.get(&target.organization_id) {
            Some(OrganizationAuthority::Verified(admins)) if cited.is_some() => Some(admins),
            _ => None,
        };
        let signers = self.resolve_policy_signers(deps.exec, &target.organization_id, &bundle)?;
        let (ver_i64, head_state_hash, policy_ref) = verify_group_bundle_core(
            &bundle,
            &signers,
            admins,
            Some(&target.head),
            &existing_cp,
            author_uid,
            &mut self.working_caller,
        )?;
        self.check_policy_signer_identities(&target.organization_id, &bundle, admins)?;
        let admins = admins.map(|it| it.directory().admins_head().principal_id.clone());
        self.record_policy_signers("group", &target.organization_id, group_id, &bundle);
        self.keep_served(&bundle, deps.env.now_iso);
        if let Some(admins) = admins {
            let _ = self
                .staged
                .authority_parents
                .insert(group_id.clone(), admins);
        }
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
        )?;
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
        )?;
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
        // The group is verified. What can be refused now is the user's own chain.
        self.checking = None;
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
                )?;
                Ok(None)
            }
        }
    }

    /// Uses and stages a verified group, unless this pass has a newer state of it.
    pub(super) fn record_staged_group(
        &mut self,
        principal_id: &str,
        organization_id: &str,
        ver_i64: i64,
        head_state_hash: String,
        policy_ref: GroupPrincipalPolicyRef,
    ) -> Result<(), SyncError> {
        let owner = self.staged.organization_of(principal_id);
        if owner.is_some_and(|owner| owner != organization_id) {
            return Err(unauthorized(format!(
                "group {principal_id} is claimed for organization {organization_id} and for another"
            )));
        }
        let is_newest = self.staged.stage_checkpoint(StagedPolicyCheckpoint {
            principal_type: "group",
            principal_id: principal_id.to_owned(),
            organization_id: organization_id.to_owned(),
            version: ver_i64,
            state_hash: head_state_hash,
        });
        if !is_newest {
            return Ok(());
        }
        let _ = self
            .working_policies
            .insert(policy_ref.principal_id.clone(), policy_ref.clone());
        let _ = self
            .staged
            .policies
            .insert(policy_ref.principal_id.clone(), policy_ref);
        Ok(())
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
