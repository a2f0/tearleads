//! Reads who founded the organizations of new root folders, for
//! [`super::step_policy_warmup::GroupPolicyWarmupStep`].
//!
//! One folder of a batch may be from an organization whose policy cannot be read.
//! That is noted for the organization and stops no other folder.

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, get_trusted_user_identity_pin,
};

use super::SyncError;
use super::executor_principals::StagedGroupPolicyWarmup;
use super::root_founders::{Founder, Founders};
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::step_policy_warmup::{BundleTargetKind, GroupPolicyWarmupStep};
use super::step_policy_warmup_authority::OrganizationAuthority;

/// Whose founder the new root folders need.
#[derive(Debug, Default)]
pub(super) struct FounderReads {
    pub(super) organizations: BTreeSet<String>,
    /// Whether the first of these is being asked for, so that a failure is its own.
    is_asking: bool,
}

impl GroupPolicyWarmupStep {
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
        self.founder_reads.organizations = founders.to_ask(deps.storage, projections)?;
        self.staged.founders = founders;
        Ok(())
    }

    /// Asks for the next organization's policy, unless a group needed it already.
    pub(super) fn ask_next_founder<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        while let Some(organization_id) = self.founder_reads.organizations.first().cloned() {
            let directory = match self.authorities.get(&organization_id) {
                Some(OrganizationAuthority::Named(directory)) => directory,
                Some(OrganizationAuthority::Verified(admins)) => admins.directory(),
                None => {
                    self.founder_reads.is_asking = true;
                    let kind = BundleTargetKind::Organization { organization_id };
                    return self.fetch_authority(deps, kind).map(Some);
                }
            };
            let founder = Founder::Known(directory.founder().to_owned());
            self.note_founder(founder);
        }
        Ok(None)
    }

    fn note_founder(&mut self, founder: Founder) {
        self.founder_reads.is_asking = false;
        if let Some(organization_id) = self.founder_reads.organizations.pop_first() {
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
                Err(err) if self.founder_reads.is_asking => err,
                progress => return progress,
            };
            self.note_founder(match err {
                SyncError::Keying(refusal) => Founder::Refused(refusal),
                err @ (SyncError::Repo(_)
                | SyncError::Port(PortError::Busy(_) | PortError::Io(_))) => return Err(err),
                _ => Founder::Unread,
            });
        }
    }
}
