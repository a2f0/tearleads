//! Reads who may sign for a group from outside it, for
//! [`crate::sync::steps::policy::step_policy_warmup::GroupPolicyWarmupStep`]: first the organization's
//! policy, then the Admins group that it names.

use tearleads_client::ports::HttpRequest;
use tearleads_client::repos::checkpoints::PrincipalPolicyCheckpoint;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};

use crate::admin::policy_history::principal_history_scope_id;
use crate::sync::mutations::projection_signers::Named;
use crate::sync::runner::executor::{DefaultSyncLaneExecutor, scoped_user_key};
use crate::sync::runner::executor_peer_collect::collect_missing_policy_bundle_signer_users;
use crate::sync::runner::executor_principal_signers::{
    ReferencedGroupTarget, resolve_policy_signers_for_bundle,
};
use crate::sync::runner::executor_principals::StagedPolicyCheckpoint;
use crate::sync::steps::policy::step_policy_warmup::parse::{
    PolicyBundleWire, VerifiedPolicyBundleRef,
};
use crate::sync::steps::policy::step_policy_warmup::{
    BundleTargetKind, GroupPolicyWarmupStep, PendingChildPolicy,
};
use crate::sync::steps::policy::step_policy_warmup_pages::{
    GroupBundleVerifyContext, resumed_in, verify_group_bundle_core,
};
use crate::sync::steps::policy::step_projection_checkpoints::{
    KeyingIncidentSubject, record_keying_security_incident,
};
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps};
use crate::sync::transport::verified_read::{MAX_VERIFIED_READ_RESTARTS, is_rollback_refusal};
use crate::sync::trust::organization_admins::{
    CitedAuthority, OrganizationAdmins, OrganizationDirectory, expected_bundle_signer_identities,
};
use crate::sync::trust::principal_sync::PrincipalPolicySignerKey;
use crate::sync::{SyncError, WriterKeyMap};

/// What is known of an organization's Admins group.
#[derive(Debug)]
pub(in crate::sync) enum OrganizationAuthority {
    /// The organization's policy names it.
    Named(OrganizationDirectory),
    /// Its own policy is verified too.
    Verified(OrganizationAdmins),
}

/// Whether the server may have answered before a change that another answer has.
fn may_be_outdated(err: &SyncError) -> bool {
    is_rollback_refusal(err)
        || matches!(
            err,
            SyncError::Keying(KeyingRefusal {
                kind: KeyingRefusalKind::Verification(KeyingVerificationCode::HashMismatch),
                ..
            })
        )
}

impl BundleTargetKind {
    /// The organization and the principal of the policy.
    pub(in crate::sync) fn policy(&self) -> (String, String) {
        let (organization_id, principal_id) = match self {
            Self::Referenced(target) => (&target.organization_id, &target.head.principal_id),
            Self::Organization { organization_id } => (organization_id, organization_id),
            Self::Admins {
                directory,
                organization_id,
            } => (organization_id, &directory.admins_head().principal_id),
        };
        (organization_id.clone(), principal_id.clone())
    }
}

impl GroupPolicyWarmupStep {
    /// Records `err` as an incident of the policy that was being verified.
    ///
    /// For the caller, who may have an excuse for the server.
    pub(in crate::sync) fn record_refusal<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        err: &SyncError,
    ) {
        if self.checking.is_some() {
            self.record_refusal_for_organization(deps, "", err);
        }
    }

    /// Records `err` as an incident of the policy being verified, or of
    /// `fallback_organization_id` if none was: an answer could not be read as a policy, or the
    /// user's own keys were being read.
    pub(in crate::sync) fn record_refusal_for_organization<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        fallback_organization_id: &str,
        err: &SyncError,
    ) {
        let (organization_id, principal_id) = match &self.checking {
            Some((org_id, principal_id)) => (org_id.as_str(), principal_id.as_str()),
            None => (fallback_organization_id, fallback_organization_id),
        };
        let subject = KeyingIncidentSubject {
            trust_domain: Some(deps.env.api_origin),
            operation: "principal.policy.recover",
            object_kind: "principal",
            object_id: Some(principal_id),
            organization_id: Some(organization_id),
        };
        record_keying_security_incident(deps.storage, &subject, err, deps.env.now_iso);
    }

    /// The policy still to read before `cited` can vouch for `target`'s signers.
    pub(in crate::sync) fn missing_authority(
        &mut self,
        target: &ReferencedGroupTarget,
        cited: &CitedAuthority,
        bundle: PolicyBundleWire<'_>,
    ) -> Result<Option<BundleTargetKind>, SyncError> {
        let organization_id = &target.organization_id;
        let (directory, verified) = match self.authorities.get(organization_id) {
            None => {
                return Ok(Some(BundleTargetKind::Organization {
                    organization_id: organization_id.clone(),
                }));
            }
            Some(OrganizationAuthority::Named(directory)) => (directory, false),
            Some(OrganizationAuthority::Verified(admins)) => (admins.directory(), true),
        };
        let group_id = &target.head.principal_id;
        directory.check_citation(group_id, cited, bundle)?;
        if let Err(outdated) = directory.check_current(group_id, cited) {
            return self.read_again(organization_id, outdated).map(Some);
        }
        Ok((!verified).then(|| BundleTargetKind::Admins {
            directory: directory.clone(),
            organization_id: organization_id.clone(),
        }))
    }

    /// Starts over with the organization's policy, unless that was tried already.
    fn read_again(
        &mut self,
        organization_id: &str,
        refusal: SyncError,
    ) -> Result<BundleTargetKind, SyncError> {
        if self.authority_restarts >= MAX_VERIFIED_READ_RESTARTS {
            return Err(refusal);
        }
        self.authority_restarts += 1;
        let _ = self.authorities.remove(organization_id);
        Ok(BundleTargetKind::Organization {
            organization_id: organization_id.to_owned(),
        })
    }

    /// Asks for the policy that `kind` names.
    pub(in crate::sync) fn fetch_authority<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        kind: BundleTargetKind,
    ) -> Result<HttpRequest, SyncError> {
        let (principal_type, principal_id, organization_id) = match &kind {
            BundleTargetKind::Organization { organization_id } => (
                "organization",
                organization_id.clone(),
                organization_id.clone(),
            ),
            BundleTargetKind::Admins {
                directory,
                organization_id,
            } => (
                "group",
                directory.admins_head().principal_id.clone(),
                organization_id.clone(),
            ),
            BundleTargetKind::Referenced(target) => (
                "group",
                target.head.principal_id.clone(),
                target.organization_id.clone(),
            ),
        };
        self.begin_policy_fetch(deps, principal_type, &principal_id, &organization_id, kind)
    }

    fn resolve_or_collect_bundle_signers(
        &self,
        exec: &DefaultSyncLaneExecutor,
        organization_id: &str,
        bundle: PolicyBundleWire<'_>,
        missing_out: Option<&mut Vec<String>>,
    ) -> Result<Vec<PrincipalPolicySignerKey>, SyncError> {
        let org = Some(organization_id);
        let base_keys = exec.signers_for_org(org);
        let keys = self.held.signers_for_org(org, &base_keys);
        let keys = self.staged.policy_signers.signers_for_org(org, &keys);
        let base_histories = exec.chain_histories_for_org(org);
        let histories = self.held.histories_for_org(org, &base_histories);
        let histories = self
            .staged
            .policy_signers
            .histories_for_org(org, &histories);
        if let Some(out) = missing_out {
            *out = collect_missing_policy_bundle_signer_users(bundle.as_value(), &keys, &histories);
            return Ok(Vec::new());
        }
        resolve_policy_signers_for_bundle(bundle.as_value(), &keys, &histories)
    }

    pub(in crate::sync) fn missing_bundle_signer_users(
        &self,
        exec: &DefaultSyncLaneExecutor,
        organization_id: &str,
        bundle: PolicyBundleWire<'_>,
    ) -> Vec<String> {
        let mut users = Vec::new();
        let _ =
            self.resolve_or_collect_bundle_signers(exec, organization_id, bundle, Some(&mut users));
        users.retain(|uid| {
            !self.held.contains_in(Some(organization_id), uid)
                && !self
                    .staged
                    .policy_signers
                    .contains_in(Some(organization_id), uid)
        });
        users
    }

    pub(in crate::sync) fn resolve_policy_signers(
        &self,
        exec: &DefaultSyncLaneExecutor,
        organization_id: &str,
        bundle: PolicyBundleWire<'_>,
    ) -> Result<Vec<PrincipalPolicySignerKey>, SyncError> {
        self.resolve_or_collect_bundle_signers(exec, organization_id, bundle, None)
    }

    /// Verifies that every unpinned signer (in `self.held` or `self.staged.policy_signers`)
    /// of `bundle` matches the `identityBundleFingerprint` committed in the authorizing
    /// prior policy state or cited `Admins` external-authority projection.
    pub(in crate::sync) fn check_policy_signer_identities(
        &self,
        organization_id: &str,
        bundle: VerifiedPolicyBundleRef<'_>,
        admins: Option<&OrganizationAdmins>,
    ) -> Result<(), SyncError> {
        if self.held.is_empty() && self.staged.policy_signers.is_empty() {
            return Ok(());
        }
        for signer in expected_bundle_signer_identities(bundle, admins) {
            let uid = signer.signer_user_id;
            let Some(person) = self.held.get_in(Some(organization_id), uid).or_else(|| {
                self.staged
                    .policy_signers
                    .get_in(Some(organization_id), uid)
            }) else {
                continue;
            };
            if !signer
                .expected_identity_fingerprint
                .is_some_and(|fp| person.matches(Named::Identity(fp)))
            {
                return Err(SyncError::Keying(KeyingRefusal::verification(
                    KeyingVerificationCode::HashMismatch,
                    format!(
                        "the identity served for policy signer {uid} does not match the authorizing policy"
                    ),
                )));
            }
        }
        Ok(())
    }

    pub(in crate::sync) fn record_policy_signers(
        &mut self,
        principal_type: &'static str,
        organization_id: &str,
        principal_id: &str,
        bundle: VerifiedPolicyBundleRef<'_>,
    ) {
        if self.staged.policy_signers.is_empty() && self.held.is_empty() {
            return;
        }
        let empty_keys = WriterKeyMap::new();
        let empty_hist = StringMap::new();
        let signers =
            collect_missing_policy_bundle_signer_users(bundle.as_value(), &empty_keys, &empty_hist);
        let key = principal_history_scope_id(principal_type, principal_id);
        if let Some(entry) = self.staged.policy_signer_refs.get_or_insert_default(&key) {
            for uid in signers {
                if self
                    .staged
                    .policy_signers
                    .contains_in(Some(organization_id), &uid)
                    || self.held.contains_in(Some(organization_id), &uid)
                {
                    let _ = entry.insert(scoped_user_key(Some(organization_id), &uid));
                }
            }
        }
    }

    #[inline(never)]
    pub(in crate::sync) fn accept_verified_bundle(
        &mut self,
        principal_type: &'static str,
        organization_id: &str,
        principal_id: &str,
        bundle: VerifiedPolicyBundleRef<'_>,
        with_admins: bool,
        now_iso: &str,
    ) -> Result<(), SyncError> {
        let admins = with_admins
            .then(|| match self.authorities.get(organization_id) {
                Some(OrganizationAuthority::Verified(admins)) => Some(admins),
                _ => None,
            })
            .flatten();
        self.check_policy_signer_identities(organization_id, bundle, admins)?;
        self.record_policy_signers(principal_type, organization_id, principal_id, bundle);
        self.keep_served(bundle, now_iso);
        Ok(())
    }

    pub(in crate::sync) fn finish_organization_verify<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        author_uid: &str,
        organization_id: String,
        existing_cp: &PrincipalPolicyCheckpoint,
        bundle: PolicyBundleWire<'_>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        self.checking = Some((organization_id.clone(), organization_id.clone()));
        let signers = self.resolve_policy_signers(deps.exec, &organization_id, bundle)?;
        let resumed = resumed_in(&self.resumed_contexts, "organization", &organization_id);
        match OrganizationDirectory::verify(
            bundle,
            &organization_id,
            &signers,
            existing_cp,
            resumed,
        ) {
            Ok(directory) => {
                let verified_bundle = VerifiedPolicyBundleRef::from_verified(bundle);
                self.accept_verified_bundle(
                    "organization",
                    &organization_id,
                    &organization_id,
                    verified_bundle,
                    false,
                    deps.env.now_iso,
                )?;
                let head = directory.head();
                let _ = self.staged.stage_checkpoint(StagedPolicyCheckpoint {
                    principal_type: "organization",
                    principal_id: organization_id.clone(),
                    organization_id: organization_id.clone(),
                    version: i64::try_from(head.version)
                        .map_err(|_| SyncError::protocol("principal policy version exceeds i64"))?,
                    state_hash: head.state_hash.clone(),
                });
                let named = OrganizationAuthority::Named(directory);
                let _ = self.authorities.insert(organization_id, named);
                self.resume_child(deps, author_uid)
            }
            Err(err) if may_be_outdated(&err) => {
                let kind = self.read_again(&organization_id, err)?;
                self.fetch_authority(deps, kind).map(Some)
            }
            Err(err) => Err(err),
        }
    }

    pub(in crate::sync) fn finish_admins_verify<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        author_uid: &str,
        directory: OrganizationDirectory,
        organization_id: String,
        existing_cp: &PrincipalPolicyCheckpoint,
        bundle: PolicyBundleWire<'_>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let admins_id = directory.admins_head().principal_id.clone();
        self.checking = Some((organization_id.clone(), admins_id.clone()));
        let signers = self.resolve_policy_signers(deps.exec, &organization_id, bundle)?;
        let resumed = resumed_in(&self.resumed_contexts, "group", &admins_id);
        let verified = verify_group_bundle_core(
            bundle,
            &GroupBundleVerifyContext {
                signers: &signers,
                admins: None,
                expected_head: Some(directory.admins_head()),
                existing_cp,
                resumed,
                author_uid,
            },
            &mut self.working_caller,
        );
        let (ver_i64, head_state_hash, policy_ref) = match verified {
            Ok(verified) => verified,
            Err(err) if may_be_outdated(&err) => {
                let kind = self.read_again(&organization_id, err)?;
                return self.fetch_authority(deps, kind).map(Some);
            }
            Err(err) => return Err(err),
        };
        let verified_bundle = VerifiedPolicyBundleRef::from_verified(bundle);
        let admins = OrganizationAdmins::of_verified(directory, verified_bundle)?;
        self.accept_verified_bundle(
            "group",
            &organization_id,
            &admins_id,
            verified_bundle,
            false,
            deps.env.now_iso,
        )?;
        self.record_staged_group(
            &admins_id,
            &organization_id,
            ver_i64,
            head_state_hash,
            policy_ref,
        )?;
        let _ = self
            .authorities
            .insert(organization_id, OrganizationAuthority::Verified(admins));
        self.resume_child(deps, author_uid)
    }

    /// Goes on with the group whose signers needed an authority.
    fn resume_child<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        author_uid: &str,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let Some(child) = self.pending_child.take() else {
            return Ok(None);
        };
        let PendingChildPolicy {
            target,
            existing_cp,
            bundle,
        } = *child;
        self.finish_referenced_group_verify(deps, author_uid, target, existing_cp, bundle)
    }
}
