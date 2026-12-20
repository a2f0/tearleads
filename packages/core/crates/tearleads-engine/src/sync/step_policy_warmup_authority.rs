//! Reads who may sign for a group from outside it, for
//! [`super::step_policy_warmup::GroupPolicyWarmupStep`]: first the organization's
//! policy, then the Admins group that it names.

use serde_json::Value;
use tearleads_client::ports::HttpRequest;
use tearleads_client::repos::checkpoints::PrincipalPolicyCheckpoint;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::{KeyingRefusal, KeyingRefusalKind, KeyingVerificationCode};

use super::SyncError;
use super::executor::DefaultSyncLaneExecutor;
use super::executor_peer_collect::collect_missing_policy_bundle_signer_users;
use super::executor_principal_signers::{ReferencedGroupTarget, resolve_policy_signers_for_bundle};
use super::executor_principals::StagedPolicyCheckpoint;
use super::organization_admins::{CitedAuthority, OrganizationAdmins, OrganizationDirectory};
use super::principal_sync::PrincipalPolicySignerKey;
use super::step_http::{StepPorts, StepRuntimeDeps};
use super::step_policy_warmup::{
    BundleTargetKind, GroupPolicyWarmupStep, PendingChildPolicy, verify_group_bundle_core,
};
use super::step_projection_checkpoints::record_keying_security_incident;
use super::verified_read::{MAX_VERIFIED_READ_RESTARTS, is_rollback_refusal};

/// What is known of an organization's Admins group.
#[derive(Debug)]
pub(super) enum OrganizationAuthority {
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

impl GroupPolicyWarmupStep {
    /// Records `err` as an incident of the policy that was being verified.
    ///
    /// For the caller, who may have an excuse for the server.
    pub(super) fn record_refusal<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        err: &SyncError,
    ) {
        if let Some((organization_id, principal_id)) = &self.checking {
            record_keying_security_incident(
                deps.storage,
                Some(deps.env.api_origin),
                "principal.policy.recover",
                "principal",
                Some(principal_id),
                Some(organization_id),
                err,
                deps.env.now_iso,
            );
        }
    }

    /// The policy still to read before `cited` can vouch for `target`'s signers.
    pub(super) fn missing_authority(
        &mut self,
        target: &ReferencedGroupTarget,
        cited: &CitedAuthority,
        bundle: &Value,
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
    pub(super) fn fetch_authority<P: StepPorts>(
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

    pub(super) fn resolve_policy_signers(
        &self,
        exec: &DefaultSyncLaneExecutor,
        bundle: &Value,
    ) -> Result<Vec<PrincipalPolicySignerKey>, SyncError> {
        let keys = self.held.signers(exec.signer_public_keys());
        let keys = self.staged.policy_signers.signers(&keys);
        let histories = self.held.histories(exec.trusted_chain_histories());
        let histories = self.staged.policy_signers.histories(&histories);
        resolve_policy_signers_for_bundle(bundle, &keys, &histories)
    }

    pub(super) fn record_policy_signers(
        &mut self,
        principal_type: &'static str,
        principal_id: &str,
        bundle: &Value,
    ) {
        if self.staged.policy_signers.is_empty() {
            return;
        }
        let empty_keys = super::WriterKeyMap::new();
        let empty_hist = StringMap::new();
        let signers = collect_missing_policy_bundle_signer_users(bundle, &empty_keys, &empty_hist);
        let entry = self
            .staged
            .policy_signer_refs
            .entry((principal_type, principal_id.to_owned()))
            .or_default();
        for uid in signers {
            if self.staged.policy_signers.contains(&uid) {
                let _ = entry.insert(uid);
            }
        }
    }

    pub(super) fn finish_organization_verify<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        author_uid: &str,
        organization_id: String,
        existing_cp: &PrincipalPolicyCheckpoint,
        bundle: &Value,
    ) -> Result<Option<HttpRequest>, SyncError> {
        self.checking = Some((organization_id.clone(), organization_id.clone()));
        let signers = self.resolve_policy_signers(deps.exec, bundle)?;
        match OrganizationDirectory::verify(bundle, &organization_id, &signers, existing_cp) {
            Ok(directory) => {
                self.record_policy_signers("organization", &organization_id, bundle);
                self.keep_if_needed_again(bundle, deps.env.now_iso);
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

    pub(super) fn finish_admins_verify<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        author_uid: &str,
        directory: OrganizationDirectory,
        organization_id: String,
        existing_cp: &PrincipalPolicyCheckpoint,
        bundle: &Value,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let admins_id = directory.admins_head().principal_id.clone();
        self.checking = Some((organization_id.clone(), admins_id.clone()));
        let signers = self.resolve_policy_signers(deps.exec, bundle)?;
        let verified = verify_group_bundle_core(
            bundle,
            &signers,
            None,
            Some(directory.admins_head()),
            existing_cp,
            author_uid,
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
        let admins = OrganizationAdmins::of_verified(directory, bundle)?;
        self.record_policy_signers("group", &admins_id, bundle);
        self.keep_if_needed_again(bundle, deps.env.now_iso);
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
