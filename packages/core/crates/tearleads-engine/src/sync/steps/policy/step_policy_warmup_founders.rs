//! Reads who founded the organizations of new root folders, for
//! [`crate::sync::steps::policy::step_policy_warmup::GroupPolicyWarmupStep`].
//!
//! One folder of a batch may be from an organization whose policy cannot be read.
//! That is noted for the organization and stops no other folder. Only what concerns
//! the account or this device ends the batch.

use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, get_trusted_user_identity_pin,
};
use tearleads_core::canonical::StringSet;

use crate::sync::SyncError;
use crate::sync::runner::executor_principals::StagedGroupPolicyWarmup;
use crate::sync::steps::policy::step_policy_warmup::parse::ServedProjectionsWire;
use crate::sync::steps::policy::step_policy_warmup::{BundleTargetKind, GroupPolicyWarmupStep};
use crate::sync::steps::policy::step_policy_warmup_authority::OrganizationAuthority;
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use crate::sync::trust::root_founders::{Founder, Founders, NEEDS_TWO_FACTORS};

/// Whose founder the new root folders need.
#[derive(Debug, Default)]
pub(in crate::sync) struct FounderReads {
    waiting: StringSet,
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
}

impl GroupPolicyWarmupStep {
    /// Reads who founded `organization_id`, and nothing else. [`Self::advance`] hands
    /// on why that fails.
    pub(in crate::sync) fn for_founder_of<P: StepPorts>(
        deps: &StepRuntimeDeps<'_, P>,
        organization_id: String,
    ) -> Self {
        let mut step = Self::for_targets(deps, Vec::new());
        let _ = step.founder_reads.waiting.insert(organization_id);
        step
    }

    /// Plans to read the organizations that the new root folders of `projections`
    /// name, once their groups are read.
    pub(in crate::sync) fn read_founders_of<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        projections: ServedProjectionsWire<'_>,
    ) -> Result<(), SyncError> {
        let author = deps.exec.author();
        let pin = get_trusted_user_identity_pin(
            deps.storage,
            deps.env.api_origin,
            &author.signer_user_id,
        )?;
        let own = pin.is_some_and(|pin| pin.provenance == IdentityPinProvenance::SelfPin);
        let founders = Founders::known_to(author, own);
        self.founder_reads.waiting = founders.to_ask(deps.storage, projections.as_slice())?;
        self.staged.founders = founders;
        Ok(())
    }

    /// Asks for the next organization's policy, unless a group needed it already. Once
    /// every founder is noted, the policies are complete.
    pub(in crate::sync) fn ask_next_founder<P: StepPorts>(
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

    pub(in crate::sync) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
    ) -> Result<SyncStepProgress<StagedGroupPolicyWarmup>, SyncError> {
        loop {
            let err = match self.advance(deps, incoming.take(), warmed_users) {
                Err(err) if self.founder_reads.asking.is_some() => err,
                progress => return progress,
            };
            self.note_founder(match err {
                SyncError::Keying(refusal) => Founder::Refused(refusal),
                err @ (SyncError::Repo(_)
                | SyncError::Port(
                    PortError::Busy(_) | PortError::StorageFull(_) | PortError::Io(_),
                )
                | SyncError::AccountDeleted(_)
                | SyncError::AccountSuspended(_)
                | SyncError::TwoFactorRequired(_)
                | SyncError::SessionActorChanged(_)) => return Err(err),
                SyncError::HttpStatus(http) if http.code.as_deref() == Some(NEEDS_TWO_FACTORS) => {
                    Founder::NeedsTwoFactors(http.message)
                }
                SyncError::Crypto(message) | SyncError::Protocol(message) => {
                    Founder::Unusable(message)
                }
                // The API asks for a payment only when a policy is written.
                _ => Founder::Unread,
            });
        }
    }
}
