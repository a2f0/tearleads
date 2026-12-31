//! Looks into a record of a permanent deletion that contradicts what this device
//! verified about the document, and takes it back if it is false.
//!
//! An earlier build accepted the proof of a deletion in any organization, so a
//! server could make it delete a document with a proof of its own making. The
//! document is true where the user founded the organization: no server can sign that.

use std::collections::VecDeque;
use tearleads_core::canonical::StringSet;

use tearleads_client::ports::{
    BulkCryptoPort, ClockPort, HttpPort, HttpResponse, PortError, RngPort, StoragePort,
    WebSocketPort,
};
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::false_deletions::{
    list_contradicted_deletions, settle_contradicted_deletions,
};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, get_trusted_user_identity_pin,
};
use tearleads_client::repos::incidents::{SecurityIncidentWrite, append_security_incident};
use tearleads_client::repos::watermarks::list_owed_document_lane_containers;
use tearleads_client::repos::{RepoError, run_in_savepoint};
use tearleads_core::keying::KeyingVerificationCode;

use crate::blobs::BlobStorePort;

use crate::sync::SyncError;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::steps::doc::step_doc::{DocSyncPhase, DocumentSyncStepMachine};
use crate::sync::steps::doc::step_doc_purge::RecoverDocumentPurgeStep;
use crate::sync::steps::policy::step_policy_warmup::GroupPolicyWarmupStep;
use crate::sync::steps::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, run_step_machine_blocking,
};
use crate::sync::transport::coordinator::SyncEngine;
use crate::sync::transport::coordinator_lanes::SyncLaneKind;
use crate::sync::transport::coordinator_types::{
    DocumentSyncTarget, SyncEngineDeps, SyncLaneExecutor, SyncLanePorts,
};
use crate::sync::trust::root_founders::{Founder, NEEDS_TWO_FACTORS};
use crate::sync::trust::served_organization::{
    FALSE_ORGANIZATION_ACCEPTED, ORGANIZATION_UNDECIDED,
};

/// Distinct organizations where this device knows `document_id`, while a record
/// calls it deleted in another organization and nobody has looked into that yet.
///
/// # Errors
/// Returns [`SyncError`] if storage fails.
pub fn doubtful_deletion_organizations<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
) -> Result<Vec<String>, SyncError> {
    let mut orgs = Vec::new();
    for it in list_contradicted_deletions(storage)? {
        if it.document_id == document_id
            && orgs.last().map(String::as_str) != Some(it.known_organization_id.as_str())
        {
            orgs.push(it.known_organization_id);
        }
    }
    Ok(orgs)
}

/// Input filter and post-run unsettled list for contradicted-deletion checks.
#[derive(Debug, Default)]
pub(in crate::sync) struct DoubtfulDeletionState {
    pub(in crate::sync) candidate_orgs: Option<Vec<String>>,
    pub(in crate::sync) unsettled_orgs: Vec<String>,
    pub(in crate::sync) checked: bool,
}

impl DoubtfulDeletionState {
    pub(in crate::sync) fn resolve<S: StoragePort + ?Sized>(
        &mut self,
        storage: &mut S,
        document_id: &str,
    ) -> Result<Vec<String>, SyncError> {
        match self.candidate_orgs.take() {
            Some(orgs) => Ok(orgs),
            None => doubtful_deletion_organizations(storage, document_id),
        }
    }
}

/// Runs one blocking contradicted-deletion check across `target.organizations`.
pub(in crate::sync) fn run_doubtful_check<S, H, C, K, R>(
    exec: &mut DefaultSyncLaneExecutor,
    ports: &mut SyncLanePorts<'_, '_, S, H, C, K, R>,
    target: DoubtfulCheckTarget<'_>,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut machine =
        DocumentSyncStepMachine::new(target.app_kind, target.local_id, target.document_id)
            .with_doubtful_deletion_orgs(target.organizations);
    run_step_machine_blocking(
        exec,
        ports.storage,
        ports.client,
        ports.crypto,
        ports.rng,
        ports.held_citations,
        target.now_iso,
        |deps, incoming| machine.step(deps, incoming),
    )
}

/// Parameters for checking contradicted deletion records across unblocked orgs.
#[derive(Debug)]
pub struct DoubtfulCheckTarget<'a> {
    /// Document app kind (`"documents"` or `"container-metadata"`).
    pub app_kind: &'a str,
    /// Local document or container identifier.
    pub local_id: &'a str,
    /// Server document identifier.
    pub document_id: &'a str,
    /// Unblocked candidate organizations to verify.
    pub organizations: Vec<String>,
    /// Current ISO-8601 wall-clock timestamp.
    pub now_iso: &'a str,
}

/// Returns `true` when `incoming` is a synthetic deletion-check `DocumentSync`
/// lane (`local_id == ""`) and `existing` already carries a real `local_id`.
pub(in crate::sync) fn preserves_existing_local_id(
    existing: &SyncLaneKind,
    incoming: &SyncLaneKind,
) -> bool {
    matches!(
        (existing, incoming),
        (
            SyncLaneKind::DocumentSync {
                local_id: existing_id,
                ..
            },
            SyncLaneKind::DocumentSync {
                local_id: incoming_id,
                ..
            },
        ) if !existing_id.is_empty() && incoming_id.is_empty()
    )
}

impl SyncEngine {
    /// Requests a synthetic contradicted-deletion check for `document_id` without
    /// clobbering any existing real `local_id` on the same document lane.
    pub fn request_doubtful_deletion_check(&mut self, document_id: String) {
        self.request_document_sync(String::new(), document_id);
    }

    /// Executes a document or metadata-document lane, filtering contradicted
    /// deletion checks to unblocked organizations so paused orgs are never queried.
    pub(in crate::sync) fn run_document_or_doubtful<S, H, W, B, C, K, R, E>(
        &mut self,
        deps: &mut SyncEngineDeps<'_, S, H, W, B, C, K, R>,
        executor: &mut E,
        target: DocumentSyncTarget<'_>,
        check_doc_keys_pause: bool,
    ) -> Result<bool, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        W: WebSocketPort + ?Sized,
        B: BlobStorePort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
        E: SyncLaneExecutor<S, H, B, C, K, R> + ?Sized,
    {
        let DocumentSyncTarget {
            app_kind,
            local_id,
            document_id,
            now_iso,
        } = target;
        let document_id = document_id.as_str();
        if get_document_purge_checkpoint(deps.storage, document_id)?.is_some() {
            let orgs = doubtful_deletion_organizations(deps.storage, document_id)?;
            if !orgs.is_empty() {
                let unblocked: Vec<String> = orgs
                    .iter()
                    .filter(|org_id| !self.is_organization_sync_blocked(org_id))
                    .cloned()
                    .collect();
                if unblocked.is_empty() {
                    return Ok(false);
                }
                let had_paused = unblocked.len() < orgs.len();
                let mut client = self.http_client(deps.http, deps.clock)?;
                executor.check_doubtful_deletions(
                    SyncLanePorts {
                        storage: deps.storage,
                        client: &mut client,
                        crypto: deps.crypto,
                        rng: deps.rng,
                        held_citations: self.held_citations_mut(),
                    },
                    DoubtfulCheckTarget {
                        app_kind,
                        local_id,
                        document_id,
                        organizations: unblocked,
                        now_iso,
                    },
                )?;
                if get_document_purge_checkpoint(deps.storage, document_id)?.is_none() {
                    for cid in list_owed_document_lane_containers(deps.storage)? {
                        self.request_document_lane_crawl(cid);
                    }
                    if app_kind == crate::editing::CONTAINER_METADATA_APP_KIND {
                        self.request_metadata_document_sync(
                            local_id.to_owned(),
                            document_id.to_owned(),
                        );
                    }
                    return Ok(true);
                }
                return Ok(!had_paused);
            }
        }
        if local_id.is_empty() {
            return Ok(true);
        }
        if check_doc_keys_pause
            && self.is_document_keys_org_blocked(deps.storage, local_id, document_id)?
        {
            return Ok(false);
        }
        let mut client = self.http_client(deps.http, deps.clock)?;
        executor.sync_document(
            SyncLanePorts {
                storage: deps.storage,
                client: &mut client,
                crypto: deps.crypto,
                rng: deps.rng,
                held_citations: self.held_citations_mut(),
            },
            target,
        )?;
        Ok(true)
    }
}

impl DocumentSyncStepMachine {
    /// Constrains doubtful-deletion checks in this pass to the given unblocked
    /// organizations (e.g. skipping paused or session-unsettled organizations).
    #[must_use]
    pub fn with_doubtful_deletion_orgs(mut self, orgs: Vec<String>) -> Self {
        self.doubtful_deletions.candidate_orgs = Some(orgs);
        self
    }

    /// Drains organizations whose deletion check ended unsettled in this pass.
    pub fn take_unsettled_deletion_orgs(&mut self) -> Vec<String> {
        std::mem::take(&mut self.doubtful_deletions.unsettled_orgs)
    }

    /// Returns `true` when this pass entered contradicted-deletion verification.
    #[must_use]
    pub const fn checked_doubtful_deletion(&self) -> bool {
        self.doubtful_deletions.checked
    }

    pub(in crate::sync) fn step_recover_purge<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut sub: Box<RecoverDocumentPurgeStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<()>, SyncError> {
        let progress = sub.step(deps, incoming, &mut self.warmed_users);
        self.doubtful_deletions
            .unsettled_orgs
            .extend(sub.take_unsettled_deletion_orgs());
        match progress? {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = DocSyncPhase::RecoverPurge(sub);
                Ok(SyncStepProgress::NeedHttp(req))
            }
            SyncStepProgress::Done(outcome) => {
                self.pass_outcome = outcome;
                Ok(SyncStepProgress::Done(()))
            }
        }
    }
}

/// Whether the error concerns the account, session, or local storage rather than
/// one organization, so checking must stop and surface it right away.
const fn is_fatal_check_error(err: &SyncError) -> bool {
    err.is_http_status(401)
        || matches!(
            err,
            SyncError::Port(
                PortError::Unavailable(_)
                    | PortError::Busy(_)
                    | PortError::StorageFull(_)
                    | PortError::Io(_)
                    | PortError::InvalidInput(_)
                    | PortError::CryptoFailed(_)
            ) | SyncError::Repo(RepoError::Storage(_) | RepoError::Schema(_))
                | SyncError::AccountDeleted(_)
                | SyncError::AccountSuspended(_)
                | SyncError::TwoFactorRequired(_)
                | SyncError::SessionActorChanged(_)
        )
}

/// Whether one organization's answer did not arrive yet (or waits for an
/// organization-level second factor): defer so later candidate organizations can
/// still be checked, and surface if none reverses the deletion.
fn is_per_org_retryable(err: &SyncError) -> bool {
    err.is_transient_failure()
        || matches!(err, SyncError::Port(PortError::Network(_)))
        || matches!(
            err,
            SyncError::HttpStatus(http) if http.code.as_deref() == Some(NEEDS_TWO_FACTORS)
        )
}

/// Result of checking a contradicted deletion record.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeletionCheckOutcome {
    /// No verified founder answer arrived (missing own pin, refusal, or unverifiable policy).
    Unsettled,
    /// Verified founder was somebody else; the deletion record stays and was marked settled.
    Kept,
    /// Verified founder was the user; the false deletion record was taken back.
    Reversed,
}

/// Asks each contradicted organization who founded it, stopping as soon as one
/// proves the deletion false.
pub(in crate::sync) struct CheckDeletionsStep {
    remaining: VecDeque<String>,
    active: Option<(String, GroupPolicyWarmupStep, StringSet)>,
    settled_any: bool,
    unsettled_orgs: Vec<String>,
    deferred_err: Option<SyncError>,
}

impl CheckDeletionsStep {
    pub(in crate::sync) fn new(organization_ids: Vec<String>) -> Self {
        Self {
            remaining: VecDeque::from(organization_ids),
            active: None,
            settled_any: false,
            unsettled_orgs: Vec::new(),
            deferred_err: None,
        }
    }

    pub(in crate::sync) fn take_unsettled_orgs(&mut self) -> Vec<String> {
        std::mem::take(&mut self.unsettled_orgs)
    }

    /// An answer that is refused or not to be verified settles nothing until the next
    /// start, and lets later candidate organizations still be checked.
    pub(in crate::sync) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
    ) -> Result<SyncStepProgress<DeletionCheckOutcome>, SyncError> {
        let own_id = deps.exec.author().signer_user_id.clone();
        loop {
            let (organization_id, mut policy, mut org_warmed) = if let Some(active) =
                self.active.take()
            {
                active
            } else {
                let Some(organization_id) = self.remaining.pop_front() else {
                    if let Some(err) = self.deferred_err.take() {
                        return Err(err);
                    }
                    let outcome = if self.settled_any {
                        DeletionCheckOutcome::Kept
                    } else {
                        DeletionCheckOutcome::Unsettled
                    };
                    return Ok(SyncStepProgress::Done(outcome));
                };
                let pin =
                    get_trusted_user_identity_pin(deps.storage, deps.env.api_origin, &own_id)?;
                if pin.is_none_or(|pin| pin.provenance != IdentityPinProvenance::SelfPin) {
                    self.unsettled_orgs.push(organization_id);
                    self.unsettled_orgs.extend(self.remaining.drain(..));
                    return Ok(SyncStepProgress::Done(DeletionCheckOutcome::Unsettled));
                }
                let policy = GroupPolicyWarmupStep::for_founder_of(deps, organization_id.clone());
                (organization_id, policy, warmed_users.clone())
            };
            match policy.advance(deps, incoming.take(), &mut org_warmed) {
                Ok(SyncStepProgress::NeedHttp(request)) => {
                    self.active = Some((organization_id, policy, org_warmed));
                    return Ok(SyncStepProgress::NeedHttp(request));
                }
                // Staged policy checkpoints and group keys are discarded: the
                // organization may be made up. (Signer warmup still observes
                // referenced signers.)
                Ok(SyncStepProgress::Done(read)) => {
                    warmed_users.extend(org_warmed);
                    if let Some(Founder::Known(founder)) = read.founders.asked.get(&organization_id)
                    {
                        let is_own = *founder == own_id;
                        Self::settle(deps, &organization_id, is_own)?;
                        if is_own {
                            return Ok(SyncStepProgress::Done(DeletionCheckOutcome::Reversed));
                        }
                        self.settled_any = true;
                    } else {
                        self.unsettled_orgs.push(organization_id);
                    }
                }
                Err(err) if is_fatal_check_error(&err) => return Err(err),
                Err(err) if is_per_org_retryable(&err) => {
                    if self.deferred_err.is_none() {
                        self.deferred_err = Some(err);
                    }
                }
                Err(err) => {
                    policy.record_refusal_for_organization(deps, &organization_id, &err);
                    self.unsettled_orgs.push(organization_id);
                }
            }
        }
    }

    fn settle<P: StepPorts>(
        deps: &mut StepRuntimeDeps<'_, P>,
        organization_id: &str,
        is_own: bool,
    ) -> Result<(), SyncError> {
        let now_iso = deps.env.now_iso;
        let operation = if is_own {
            FALSE_ORGANIZATION_ACCEPTED
        } else {
            ORGANIZATION_UNDECIDED
        };
        run_in_savepoint(deps.storage, "settle_false_deletions", |tx| {
            for it in settle_contradicted_deletions(tx, organization_id, is_own, now_iso)? {
                let evidence = tearleads_core::canonical::StringMap::from([(
                    "eventHash".to_owned(),
                    it.purge_event_hash,
                )]);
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
