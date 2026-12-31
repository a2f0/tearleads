//! Resumable verified document-purge recovery sub-machine
//! ([`RecoverDocumentPurgeStep`]) triggered when `DocumentSyncStepMachine`
//! receives coded `404 document_not_found`.
//!
//! Bare `404` responses (without `code == "document_not_found"`) never enter
//! this machine and preserve all local document data and queued edits.

use std::fmt;
use tearleads_core::canonical::StringSet;

use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::checkpoints::{
    PrincipalPolicyPin, get_principal_policy_checkpoint, list_access_manifest_checkpoints_of_object,
};
use tearleads_client::repos::documents::get_document_projection;
use tearleads_client::repos::identity_pins::get_effective_user_identity_pin;

use tearleads_core::keying::KeyingVerificationCode;

use crate::editing::EditingError;

use crate::sync::deletions::purge::DocumentPurgeLocalMode;
use crate::sync::deletions::purge_claim::PurgeClaim;
use crate::sync::deletions::purge_parse::VerifiedCurrentFolder;
use crate::sync::deletions::purge_signers::VouchForSignersStep;
use crate::sync::deletions::purge_standing::{contradiction, refused_as_contradiction};
use crate::sync::deletions::purge_types::PurgeClaimCommitContext;
use crate::sync::ids::DocumentId;
use crate::sync::mutations::wire_types::{is_already_deleted_container_error, is_forbidden_error};
use crate::sync::runner::executor_peer_warmup::{
    PeerChainWarmupStep, warm_pinned_root_signers_from_storage,
};
use crate::sync::runner::executor_principals::commit_warmed_group_policies;
use crate::sync::runner::executor_workflows::DocumentSyncPassOutcome;
use crate::sync::steps::policy::step_policy_warmup::GroupPolicyWarmupStep;
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};
use crate::sync::transport::false_deletions::CheckDeletionsStep;
use crate::sync::{SyncError, is_sha256_hex, validate_path_segment};

/// Returns `true` iff `err` is an authoritative coded `404 document_not_found`.
#[must_use]
pub(in crate::sync) fn is_authoritative_doc_not_found(err: &SyncError) -> bool {
    err.is_not_found_with_code("document_not_found")
}

/// What is under way.
enum PurgeRecoveryPhase {
    /// The document is recorded as deleted, in an organization that it is not in.
    CheckRecord(Box<CheckDeletionsStep>),
    StartFetchProof,
    AwaitProof,
    /// This device has verified a later state of a folder on the path than the purge
    /// names, so it reads that folder as it is now.
    ReadFolder {
        claim: Box<PurgeClaim>,
        sub: Box<FetchVerifiedProjectionStep>,
    },
    /// The groups whose members signed the purge or the history.
    WarmPolicies {
        claim: Box<PurgeClaim>,
        sub: Box<GroupPolicyWarmupStep>,
    },
    VouchForSigners {
        claim: Box<PurgeClaim>,
        sub: Box<VouchForSignersStep>,
    },
    WarmSigners {
        claim: Box<PurgeClaim>,
        sub: Box<PeerChainWarmupStep>,
        attempted: StringSet,
    },
    Done,
}

/// Resumable sub-machine that reads `GET /documents/{id}/purge`, follows the proof
/// from what this device has verified of the document to its purge event, and
/// commits terminal local teardown or read-only Recovery detachment.
///
/// It loads a group only if this device knows it already, and takes over the key of
/// a new person only if a verified state commits to it. So a proof that does not hold
/// leaves nothing behind.
pub(in crate::sync) struct RecoverDocumentPurgeStep {
    app_kind: String,
    local_id: String,
    document_id: String,
    unsettled_deletion_orgs: Vec<String>,
    phase: PurgeRecoveryPhase,
}

impl fmt::Debug for RecoverDocumentPurgeStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RecoverDocumentPurgeStep")
            .field("app_kind", &self.app_kind)
            .field("local_id", &self.local_id)
            .field("document_id", &self.document_id)
            .finish_non_exhaustive()
    }
}

impl RecoverDocumentPurgeStep {
    #[must_use]
    pub(in crate::sync) fn new(app_kind: String, local_id: String, document_id: String) -> Self {
        Self {
            app_kind,
            local_id,
            document_id,
            unsettled_deletion_orgs: Vec::new(),
            phase: PurgeRecoveryPhase::StartFetchProof,
        }
    }

    /// Looks into the record of a deletion, instead of proving a new one.
    pub(in crate::sync) fn checking(mut self, known_organization_ids: Vec<String>) -> Self {
        let check = CheckDeletionsStep::new(known_organization_ids);
        self.phase = PurgeRecoveryPhase::CheckRecord(Box::new(check));
        self
    }

    pub(in crate::sync) fn take_unsettled_deletion_orgs(&mut self) -> Vec<String> {
        std::mem::take(&mut self.unsettled_deletion_orgs)
    }

    #[inline(never)]
    pub(in crate::sync) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
    ) -> Result<SyncStepProgress<DocumentSyncPassOutcome>, SyncError> {
        loop {
            match std::mem::replace(&mut self.phase, PurgeRecoveryPhase::Done) {
                PurgeRecoveryPhase::CheckRecord(mut check) => {
                    let progress = check.step(deps, incoming.take(), warmed_users);
                    self.unsettled_deletion_orgs
                        .extend(check.take_unsettled_orgs());
                    return match progress? {
                        SyncStepProgress::NeedHttp(req) => {
                            self.phase = PurgeRecoveryPhase::CheckRecord(check);
                            Ok(SyncStepProgress::NeedHttp(req))
                        }
                        SyncStepProgress::Done(outcome) => Ok(SyncStepProgress::Done(
                            DocumentSyncPassOutcome::DeletionChecked(outcome),
                        )),
                    };
                }
                PurgeRecoveryPhase::StartFetchProof => {
                    let req = self.build_fetch_proof_request(deps)?;
                    self.phase = PurgeRecoveryPhase::AwaitProof;
                    return Ok(SyncStepProgress::NeedHttp(req));
                }
                PurgeRecoveryPhase::AwaitProof => {
                    let raw = require_incoming_response(incoming.take(), "doc_purge_proof")?;
                    let proof = match decode_step_json_response(raw) {
                        Ok(val) => val,
                        Err(SyncError::HttpStatus(http)) if http.status == 404 => {
                            return Err(SyncError::MissingPurgeProof);
                        }
                        Err(err) => return Err(err),
                    };
                    let claim =
                        PurgeClaim::read(deps.storage, proof, DocumentId::new(&self.document_id))
                            .map_err(refused_as_contradiction)?;
                    self.phase = start_proving(deps, Box::new(claim))?;
                }
                PurgeRecoveryPhase::ReadFolder { claim, sub } => {
                    if let Some(req) =
                        self.step_read_folder(deps, claim, sub, incoming.take(), warmed_users)?
                    {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                PurgeRecoveryPhase::WarmPolicies { claim, sub } => {
                    if let Some(req) =
                        self.step_warm_policies(deps, claim, sub, incoming.take(), warmed_users)?
                    {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                PurgeRecoveryPhase::VouchForSigners { claim, mut sub } => {
                    match sub
                        .step(deps, incoming.take())
                        .map_err(refused_as_contradiction)?
                    {
                        SyncStepProgress::NeedHttp(req) => {
                            self.phase = PurgeRecoveryPhase::VouchForSigners { claim, sub };
                            return Ok(SyncStepProgress::NeedHttp(req));
                        }
                        SyncStepProgress::Done(()) => self.phase = warm_signers(deps, claim)?,
                    }
                }
                PurgeRecoveryPhase::WarmSigners {
                    claim,
                    mut sub,
                    mut attempted,
                } => match sub
                    .step(deps, incoming.take(), &mut attempted)
                    .map_err(refused_as_contradiction)?
                {
                    SyncStepProgress::NeedHttp(req) => {
                        self.phase = PurgeRecoveryPhase::WarmSigners {
                            claim,
                            sub,
                            attempted,
                        };
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                    SyncStepProgress::Done(()) => {
                        self.commit_verified_purge(deps, *claim)
                            .map_err(refused_as_contradiction)?;
                        return Ok(SyncStepProgress::Done(
                            DocumentSyncPassOutcome::TerminallyPurged,
                        ));
                    }
                },
                PurgeRecoveryPhase::Done => {
                    return Ok(SyncStepProgress::Done(
                        DocumentSyncPassOutcome::TerminallyPurged,
                    ));
                }
            }
        }
    }

    fn step_read_folder<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut claim: Box<PurgeClaim>,
        mut sub: Box<FetchVerifiedProjectionStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match sub.step(deps, incoming, warmed_users) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = PurgeRecoveryPhase::ReadFolder { claim, sub };
                Ok(Some(req))
            }
            Ok(SyncStepProgress::Done(folder)) => {
                let target = claim.path.later_folder();
                if let Some(id) = target {
                    deps.exec.prime_verified_container_projection(
                        id.as_str().to_owned(),
                        folder.clone(),
                    );
                }
                claim.current_path = Some(VerifiedCurrentFolder::from_verified_projection(
                    &folder, target,
                )?);
                self.phase = warm_policies(deps, claim)?;
                Ok(None)
            }
            // Nothing shows who may delete there now. A refused answer is
            // recorded by the read itself.
            Err(err) if is_out_of_reach(&err) => Err(SyncError::MissingPurgeProof),
            Err(err) => Err(err),
        }
    }

    fn step_warm_policies<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        claim: Box<PurgeClaim>,
        mut sub: Box<GroupPolicyWarmupStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match sub
            .step(deps, incoming, warmed_users)
            .map_err(refused_as_contradiction)?
        {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = PurgeRecoveryPhase::WarmPolicies { claim, sub };
                Ok(Some(req))
            }
            SyncStepProgress::Done(staged) => {
                commit_warmed_group_policies(deps.storage, staged, deps.exec, deps.env.now_iso)?;
                deps.exec.note_trust_commit();
                let signers = deps.exec.signers_for_org(Some(&claim.organization_id));
                let people = claim.missing_signers(&signers);
                let sub = VouchForSignersStep::new(
                    claim.organization_id.clone(),
                    people,
                    claim.verified_path(),
                    claim.evidence.clone(),
                );
                self.phase = PurgeRecoveryPhase::VouchForSigners {
                    claim,
                    sub: Box::new(sub),
                };
                Ok(None)
            }
        }
    }

    fn build_fetch_proof_request<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<HttpRequest, SyncError> {
        validate_path_segment(&self.document_id, "documentId")?;
        // The server leaves out the history before the state that is named here. So this
        // names only one that this device has verified, and not the one in the row of
        // the note, which can be out of a restored file.
        let organization_id = get_document_projection(deps.storage, &self.local_id)
            .ok()
            .flatten()
            .and_then(|p| p.organization_id);
        let cp_hash =
            list_access_manifest_checkpoints_of_object(deps.storage, "document", &self.document_id)
                .unwrap_or_default()
                .into_iter()
                .find(|cp| {
                    let known = organization_id.as_ref();
                    known.is_none_or(|known| *known == cp.organization_id)
                })
                .map(|cp| cp.manifest_hash)
                .filter(|h| is_sha256_hex(h));
        let path = match cp_hash {
            Some(hash) => {
                format!(
                    "/documents/{}/purge?documentCheckpointManifestHash={hash}",
                    self.document_id
                )
            }
            None => format!("/documents/{}/purge", self.document_id),
        };
        deps.env
            .build_json_request(HttpMethod::Get, &path, None, true)
    }

    fn commit_verified_purge<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        claim: PurgeClaim,
    ) -> Result<(), SyncError> {
        let mut staged = None;
        let rng = &mut *deps.rng;
        let mut editing_sessions = deps.editing_sessions.as_deref_mut();
        {
            let mut flush = |tx: &mut P::Storage, local_id: &str| -> Result<bool, SyncError> {
                let Some(sessions) = editing_sessions.as_deref_mut() else {
                    return Ok(false);
                };
                staged = sessions
                    .stage_dirty_for_purge_in_tx(
                        tx,
                        rng,
                        &self.app_kind,
                        local_id,
                        deps.env.now_iso,
                    )
                    .map_err(editing_err_to_sync)?;
                Ok(staged.is_some())
            };
            let signers = deps.exec.signers_for_org(Some(&claim.organization_id));
            let commit_ctx = PurgeClaimCommitContext {
                signers: &signers,
                groups: deps.exec.group_policies(),
                document_id: DocumentId::new(&self.document_id),
                app_kind: &self.app_kind,
                now_iso: deps.env.now_iso,
                local_mode: DocumentPurgeLocalMode::AutoTeardownCleanOrDetachDirty,
            };
            let _ = claim.commit(deps.storage, &commit_ctx, Some(&mut flush))?;
        }
        if let (Some(sessions), Some(pending)) = (editing_sessions, staged) {
            sessions.commit_staged_purge_persist(deps.storage, pending);
        }
        deps.exec.remove_verified_doc_projection(&self.document_id);
        Ok(())
    }
}

fn editing_err_to_sync(err: EditingError) -> SyncError {
    match err {
        EditingError::Repo(e) => SyncError::Repo(e),
        EditingError::Port(e) => SyncError::Port(e),
        EditingError::Sync(e) => e,
        other => SyncError::Protocol(other.to_string()),
    }
}

/// Reads the folder of which this device has verified a later state, if there is
/// one. Further documents of it take the answer that the first one had.
fn start_proving<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    mut claim: Box<PurgeClaim>,
) -> Result<PurgeRecoveryPhase, SyncError> {
    let Some(folder) = claim.path.later_folder() else {
        return warm_policies(deps, claim);
    };
    if let Some(known) = deps
        .exec
        .cached_container_projection(deps.storage, folder.as_str())?
    {
        claim.current_path = Some(VerifiedCurrentFolder::from_verified_projection(
            known,
            Some(folder),
        )?);
        return warm_policies(deps, claim);
    }
    let sub = Box::new(FetchVerifiedProjectionStep::container(folder.as_str()));
    Ok(PurgeRecoveryPhase::ReadFolder { claim, sub })
}

/// Loads the groups that the evidence names. One that only the proof brings up is
/// not asked for: that would take over the keys of whoever signed it. If somebody
/// signed who is new here, the groups have to tell who their members are.
fn warm_policies<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    claim: Box<PurgeClaim>,
) -> Result<PurgeRecoveryPhase, SyncError> {
    let mut vouched = Vec::new();
    claim.verified_path().collect_group_refs(&mut vouched);
    let vouched_keys: tearleads_core::canonical::StringSet = vouched
        .into_iter()
        .map(|group| {
            format!(
                "{}:{}{}",
                group.organization_id.len(),
                group.organization_id,
                group.head.principal_id
            )
        })
        .collect();
    let mut groups = Vec::new();
    claim.evidence.collect_group_refs(&mut groups);
    for group in &groups {
        if group.organization_id != claim.organization_id {
            return Err(contradiction(
                KeyingVerificationCode::ObjectMismatch,
                "a folder on the path names a group of another organization",
            ));
        }
        let key = format!(
            "{}:{}{}",
            group.organization_id.len(),
            group.organization_id,
            group.head.principal_id
        );
        if vouched_keys.contains(&key) {
            continue;
        }
        let id = &group.head.principal_id;
        let known = get_principal_policy_checkpoint(deps.storage, "group", id)?;
        if known.is_none_or(|known| {
            known.organization_id != group.organization_id
                || !matches!(known.pin, PrincipalPolicyPin::Pinned { .. })
        }) {
            return Err(SyncError::MissingPurgeProof);
        }
    }
    let origin = deps.env.api_origin;
    let org = Some(claim.organization_id.as_str());
    let mut is_anybody_new = false;
    for person in claim.missing_signers(&deps.exec.signers_for_org(org)) {
        let pin = get_effective_user_identity_pin(deps.storage, origin, org, &person)?;
        is_anybody_new |= pin.is_none();
    }
    let sub = if is_anybody_new {
        GroupPolicyWarmupStep::for_members(deps, groups)
    } else {
        GroupPolicyWarmupStep::for_targets(deps, groups)
    };
    let sub = Box::new(sub);
    Ok(PurgeRecoveryPhase::WarmPolicies { claim, sub })
}

/// Loads the devices of everybody who signed something that has to be verified.
/// Their identities are all pinned by now.
fn warm_signers<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    claim: Box<PurgeClaim>,
) -> Result<PurgeRecoveryPhase, SyncError> {
    let org = Some(claim.organization_id.as_str());
    let people = claim.missing_signers(&deps.exec.signers_for_org(org));
    warm_pinned_root_signers_from_storage(deps, org, &people)?;
    let missing = claim.missing_signers(&deps.exec.signers_for_org(org));
    let attempted = StringSet::new();
    let sub = Box::new(PeerChainWarmupStep::of_all_in(org, missing, &attempted).holding());
    Ok(PurgeRecoveryPhase::WarmSigners {
        claim,
        sub,
        attempted,
    })
}

// Missing/unwitnessed transparency proofs mean the folder cannot be trusted to
// prove purge authority; `TransparencySecurityViolation` stays excluded so
// rollback/equivocation propagates instead of being masked as missing proof.
fn is_out_of_reach(err: &SyncError) -> bool {
    is_already_deleted_container_error(err)
        || is_forbidden_error(err)
        || matches!(
            err,
            SyncError::Keying(_) | SyncError::TransparencyProofRefused(_)
        )
}
