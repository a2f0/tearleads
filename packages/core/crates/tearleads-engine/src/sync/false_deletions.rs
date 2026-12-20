//! Looks into a record of a permanent deletion that contradicts what this device
//! verified about the document, and takes it back if it is false.
//!
//! An earlier build accepted the proof of a deletion in any organization, so a
//! server could make it delete a document with a proof of its own making. The
//! document is true where the user founded the organization: no server can sign that.

use std::collections::{BTreeMap, BTreeSet};

use tearleads_client::ports::{HttpResponse, PortError, StoragePort};
use tearleads_client::repos::false_deletions::{
    list_contradicted_deletions, settle_contradicted_deletions,
};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, get_trusted_user_identity_pin,
};
use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::keying::KeyingVerificationCode;

use super::SyncError;
use super::served_organization::{FALSE_ORGANIZATION_ACCEPTED, ORGANIZATION_UNDECIDED};
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use super::step_policy_warmup::{BundleTargetKind, GroupPolicyWarmupStep};

/// Where this device knows `document_id`, if a record calls it deleted in another
/// organization and nobody has looked into that yet.
///
/// # Errors
/// Returns [`SyncError`] if storage fails.
pub fn doubtful_deletion<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
) -> Result<Option<String>, SyncError> {
    let mut found = list_contradicted_deletions(storage)?.into_iter();
    Ok(found
        .find(|it| it.document_id == document_id)
        .map(|it| it.known_organization_id))
}

/// Asks one organization who founded it, for all documents that are in doubt there.
pub(super) struct CheckDeletionsStep {
    organization_id: String,
    policy: Option<GroupPolicyWarmupStep>,
}

impl CheckDeletionsStep {
    pub(super) const fn new(organization_id: String) -> Self {
        Self {
            organization_id,
            policy: None,
        }
    }

    /// An answer that does not arrive is asked for again by the sync. One that is
    /// refused or not to be verified settles nothing until the next start.
    pub(super) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<SyncStepProgress<()>, SyncError> {
        let own_id = deps.exec.author().signer_user_id.clone();
        let Some(mut policy) = self.policy.take() else {
            let pin = get_trusted_user_identity_pin(deps.storage, deps.env.api_origin, &own_id)?;
            if pin.is_none_or(|pin| pin.provenance != IdentityPinProvenance::SelfPin) {
                return Ok(SyncStepProgress::Done(()));
            }
            let organization_id = self.organization_id.clone();
            let mut policy = GroupPolicyWarmupStep::for_targets(deps, Vec::new());
            let kind = BundleTargetKind::Organization { organization_id };
            let request = policy.fetch_authority(deps, kind)?;
            self.policy = Some(policy);
            return Ok(SyncStepProgress::NeedHttp(request));
        };
        match policy.step(deps, incoming, warmed_users) {
            Ok(SyncStepProgress::NeedHttp(request)) => {
                self.policy = Some(policy);
                return Ok(SyncStepProgress::NeedHttp(request));
            }
            // Nothing of what was read is stored: the organization may be made up.
            Ok(SyncStepProgress::Done(_)) => {
                if let Some(founder) = policy.founder_of(&self.organization_id) {
                    self.settle(deps, founder == own_id)?;
                }
            }
            Err(err) if err.is_transient_failure() => return Err(err),
            Err(err @ SyncError::Repo(RepoError::Storage(_) | RepoError::Schema(_))) => {
                return Err(err);
            }
            Err(err) => policy.record_refusal(deps, &err),
        }
        Ok(SyncStepProgress::Done(()))
    }

    fn settle<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        is_own: bool,
    ) -> Result<(), SyncError> {
        let (organization_id, now_iso) = (&self.organization_id, deps.env.now_iso);
        let operation = if is_own {
            FALSE_ORGANIZATION_ACCEPTED
        } else {
            ORGANIZATION_UNDECIDED
        };
        run_in_savepoint(deps.storage, "settle_false_deletions", |tx| {
            for it in settle_contradicted_deletions(tx, organization_id, is_own, now_iso)? {
                let evidence = BTreeMap::from([("eventHash".to_owned(), it.purge_event_hash)]);
                let _ = append_security_incident(
                    tx,
                    &SecurityIncidentWrite {
                        trust_domain: None,
                        code: KeyingVerificationCode::ObjectMismatch.as_str().to_owned(),
                        operation: operation.to_owned(),
                        object_kind: "document".to_owned(),
                        object_id: Some(it.document_id),
                        organization_id: Some(it.named_organization_id),
                        evidence_hashes: evidence,
                        detected_at: now_iso.to_owned(),
                        last_detected_at: now_iso.to_owned(),
                        occurrence_count: 1,
                    },
                )?;
            }
            Ok(())
        })?;
        Ok(())
    }
}
