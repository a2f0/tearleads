//! Reads who founded the organizations of new root folders, for
//! [`super::step_policy_warmup::GroupPolicyWarmupStep`].
//!
//! One folder of a batch may be from an organization whose policy cannot be read.
//! That is noted for the organization and stops no other folder. Only what concerns
//! the account or this device ends the batch.

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, get_trusted_user_identity_pin,
};

use super::SyncError;
use super::executor_principals::StagedGroupPolicyWarmup;
use super::root_founders::{Founder, Founders, NEEDS_TWO_FACTORS};
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::step_policy_warmup::{BundleTargetKind, GroupPolicyWarmupStep};
use super::step_policy_warmup_authority::OrganizationAuthority;

/// Whose founder the new root folders need.
#[derive(Debug, Default)]
pub(super) struct FounderReads {
    waiting: BTreeSet<String>,
    /// The one that is being asked for, so that a failure is its own.
    asking: Option<String>,
}

impl FounderReads {
    /// The one that is being asked for, or else the next.
    fn current(&mut self) -> Option<String> {
        if self.asking.is_none() {
            self.asking = self.waiting.pop_first();
        }
        self.asking.clone()
    }

    /// Whether the founder of `organization_id` is still to be noted.
    pub(super) fn need(&self, organization_id: &str) -> bool {
        self.asking.as_deref() == Some(organization_id) || self.waiting.contains(organization_id)
    }
}

impl GroupPolicyWarmupStep {
    /// Reads who founded `organization_id`, and nothing else. [`Self::advance`] hands
    /// on why that fails.
    pub(super) fn for_founder_of<P: StepPorts>(
        deps: &StepRuntimeDeps<'_, P>,
        organization_id: String,
    ) -> Self {
        let mut step = Self::for_targets(deps, Vec::new());
        let _ = step.founder_reads.waiting.insert(organization_id);
        step
    }

    /// Plans to read the organizations that the new root folders of `projections`
    /// name, once their groups are read.
    pub(super) fn read_founders_of<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        projections: &[&Value],
    ) -> Result<(), SyncError> {
        let author = deps.exec.author();
        let pin = get_trusted_user_identity_pin(
            deps.storage,
            deps.env.api_origin,
            &author.signer_user_id,
        )?;
        let own = pin.is_some_and(|pin| pin.provenance == IdentityPinProvenance::SelfPin);
        let founders = Founders::known_to(author, own);
        self.founder_reads.waiting = founders.to_ask(deps.storage, projections)?;
        self.staged.founders = founders;
        Ok(())
    }

    /// Asks for the next organization's policy, unless a group needed it already. Once
    /// every founder is noted, the policies are complete.
    pub(super) fn ask_next_founder<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<SyncStepProgress<StagedGroupPolicyWarmup>, SyncError> {
        while let Some(organization_id) = self.founder_reads.current() {
            let directory = match self.authorities.get(&organization_id) {
                Some(OrganizationAuthority::Named(directory)) => directory,
                Some(OrganizationAuthority::Verified(admins)) => admins.directory(),
                None => {
                    // What another organization needed must not refuse this one's folders.
                    self.authority_restarts = 0;
                    let kind = BundleTargetKind::Organization { organization_id };
                    let request = self.fetch_authority(deps, kind)?;
                    return Ok(SyncStepProgress::NeedHttp(request));
                }
            };
            let founder = Founder::Known(directory.founder().to_owned());
            self.note_founder(founder);
        }
        Ok(SyncStepProgress::Done(self.finalize_staged(deps)))
    }

    fn note_founder(&mut self, founder: Founder) {
        if let Some(organization_id) = self.founder_reads.asking.take() {
            let _ = self.staged.founders.asked.insert(organization_id, founder);
        }
    }

    pub(super) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<SyncStepProgress<StagedGroupPolicyWarmup>, SyncError> {
        loop {
            let err = match self.advance(deps, incoming.take(), warmed_users) {
                Err(err) if self.founder_reads.asking.is_some() => err,
                progress => return progress,
            };
            self.note_founder(match err {
                SyncError::Keying(refusal) => Founder::Refused(refusal),
                err @ (SyncError::Repo(_)
                | SyncError::Port(PortError::Busy(_) | PortError::Io(_))
                | SyncError::AccountSuspended(_)
                | SyncError::TwoFactorRequired { .. }
                | SyncError::SessionActorChanged { .. }) => return Err(err),
                SyncError::HttpStatus {
                    code: Some(code),
                    message,
                    ..
                } if code == NEEDS_TWO_FACTORS => Founder::NeedsTwoFactors(message),
                SyncError::Crypto(message) | SyncError::Protocol(message) => {
                    Founder::Unusable(message)
                }
                // The API asks for a payment only when a policy is written.
                _ => Founder::Unread,
            });
        }
    }
}
