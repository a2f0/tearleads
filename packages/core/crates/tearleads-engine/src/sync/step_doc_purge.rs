//! Resumable verified document-purge recovery sub-machine
//! ([`RecoverDocumentPurgeStep`]) triggered when `DocumentSyncStepMachine`
//! receives coded `404 document_not_found`.
//!
//! Bare `404` responses (without `code == "document_not_found"`) never enter
//! this machine and preserve all local document data and queued edits.

use std::collections::BTreeSet;
use std::fmt;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError, StoragePort};
use tearleads_client::repos::checkpoints::get_access_manifest_checkpoint;
use tearleads_client::repos::documents::{get_document, get_document_projection};
use tearleads_core::canonical::{ArtifactSigner, parse_artifact_signer};

use super::document_stale_heal_support::req_field;
use super::document_sync_types::WriterKeyIdentity;
use super::executor_authz::{build_optional_policies, extract_verified_container_path_json};
use super::executor_peer_warmup::{PeerChainWarmupStep, warm_pinned_root_signers_from_storage};
use super::executor_principals::commit_warmed_group_policies;
use super::executor_workflows::DocumentSyncPassOutcome;
use super::false_deletions::CheckDeletionsStep;
use super::mutations::author::derive_container_manifest_from_state;
use super::mutations::wire_types::is_already_deleted_container_error;
use super::purge::{DocumentPurgeLocalMode, verify_and_commit_document_purge_proof_with_mode};
use super::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};
use super::step_policy_warmup::GroupPolicyWarmupStep;
use super::step_projection::FetchVerifiedProjectionStep;
use super::{SyncError, WriterKeyMap, is_sha256_hex, validate_path_segment};

/// Returns `true` iff `err` is an authoritative coded `404 document_not_found`.
#[must_use]
pub(super) fn is_authoritative_doc_not_found(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::HttpStatus {
            status: 404,
            code: Some(code),
            ..
        } if code == "document_not_found"
    )
}

struct ParsedPurgeTargets {
    proof: Value,
    organization_id: String,
    container_id: String,
    signer_user_id: String,
    signer_device_id: String,
    signer_fp: String,
}

enum PurgeRecoveryPhase {
    /// The document is recorded as deleted, in an organization that it is not in.
    CheckRecord(Box<CheckDeletionsStep>),
    StartFetchProof,
    AwaitProof,
    FetchContainerProjection {
        targets: Box<ParsedPurgeTargets>,
        sub: Box<FetchVerifiedProjectionStep>,
    },
    /// No read of the folder brought the groups that its pinned path names.
    WarmPathPolicies {
        targets: Box<ParsedPurgeTargets>,
        path: Value,
        sub: Box<GroupPolicyWarmupStep>,
    },
    WarmPurgeSigner {
        targets: Box<ParsedPurgeTargets>,
        container_projection: Value,
        warmup: PeerChainWarmupStep,
        attempted: BTreeSet<String>,
    },
    Done,
}

/// Resumable sub-machine fetching `GET /documents/{id}/purge`, verifying the
/// authorizing container projection and ML-DSA-87 purge event signature, and
/// committing terminal local teardown or read-only Recovery detachment.
pub(super) struct RecoverDocumentPurgeStep {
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
    pub(super) fn new(app_kind: String, local_id: String, document_id: String) -> Self {
        Self {
            app_kind,
            local_id,
            document_id,
            unsettled_deletion_orgs: Vec::new(),
            phase: PurgeRecoveryPhase::StartFetchProof,
        }
    }

    /// Looks into the record of a deletion, instead of proving a new one.
    pub(super) fn checking(mut self, known_organization_ids: Vec<String>) -> Self {
        let check = CheckDeletionsStep::new(known_organization_ids);
        self.phase = PurgeRecoveryPhase::CheckRecord(Box::new(check));
        self
    }

    pub(super) fn take_unsettled_deletion_orgs(&mut self) -> Vec<String> {
        std::mem::take(&mut self.unsettled_deletion_orgs)
    }

    #[inline(never)]
    pub(super) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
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
                    self.advance_after_proof(incoming.take())?;
                }
                PurgeRecoveryPhase::FetchContainerProjection { targets, mut sub } => {
                    let progress = match sub.step(deps, incoming.take(), warmed_users) {
                        // The folder was deleted too. The path that the proof
                        // kept serves instead if this device has verified it.
                        Err(err) if is_already_deleted_container_error(&err) => {
                            let path = pinned_purge_path(deps.storage, &targets.proof)?;
                            let path = path.ok_or(err)?;
                            let sub = GroupPolicyWarmupStep::for_projections(deps, &[&path]);
                            self.phase = PurgeRecoveryPhase::WarmPathPolicies {
                                targets,
                                path,
                                sub: Box::new(sub),
                            };
                            continue;
                        }
                        progress => progress?,
                    };
                    match progress {
                        SyncStepProgress::NeedHttp(req) => {
                            self.phase =
                                PurgeRecoveryPhase::FetchContainerProjection { targets, sub };
                            return Ok(SyncStepProgress::NeedHttp(req));
                        }
                        SyncStepProgress::Done(container_projection) => {
                            if self.try_commit_or_enter_signer_warmup(
                                deps,
                                targets,
                                container_projection,
                            )? {
                                return Ok(SyncStepProgress::Done(
                                    DocumentSyncPassOutcome::TerminallyPurged,
                                ));
                            }
                        }
                    }
                }
                PurgeRecoveryPhase::WarmPathPolicies { targets, path, sub } => {
                    let incoming = incoming.take();
                    if let Some(req) =
                        self.warm_path_policies(deps, incoming, warmed_users, targets, path, sub)?
                    {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                PurgeRecoveryPhase::WarmPurgeSigner {
                    targets,
                    container_projection,
                    mut warmup,
                    mut attempted,
                } => match warmup.step(deps, incoming.take(), &mut attempted)? {
                    SyncStepProgress::NeedHttp(req) => {
                        self.phase = PurgeRecoveryPhase::WarmPurgeSigner {
                            targets,
                            container_projection,
                            warmup,
                            attempted,
                        };
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                    SyncStepProgress::Done(()) => {
                        self.commit_verified_purge(deps, &targets, &container_projection)?;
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

    fn advance_after_proof(
        &mut self,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<(), SyncError> {
        let raw = require_incoming_response(incoming, "doc_purge_proof")?;
        let proof = match decode_step_json_response(raw) {
            Ok(val) => val,
            Err(SyncError::HttpStatus { status: 404, .. }) => {
                return Err(SyncError::MissingPurgeProof);
            }
            Err(err) => return Err(err),
        };
        let targets = extract_purge_targets(proof)?;
        let sub = Box::new(FetchVerifiedProjectionStep::container(
            targets.container_id.clone(),
        ));
        self.phase = PurgeRecoveryPhase::FetchContainerProjection {
            targets: Box::new(targets),
            sub,
        };
        Ok(())
    }

    /// Loads the groups of a pinned path, and then goes on as after a read of it.
    fn warm_path_policies<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
        targets: Box<ParsedPurgeTargets>,
        path: Value,
        mut sub: Box<GroupPolicyWarmupStep>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match sub.step(deps, incoming, warmed_users)? {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = PurgeRecoveryPhase::WarmPathPolicies { targets, path, sub };
                Ok(Some(req))
            }
            SyncStepProgress::Done(staged) => {
                let (_, _, _, groups, caller_keys) = deps.exec.split_trust_mut();
                commit_warmed_group_policies(
                    deps.storage,
                    staged,
                    groups,
                    caller_keys,
                    deps.env.now_iso,
                )?;
                deps.exec.note_trust_commit();
                let _ = self.try_commit_or_enter_signer_warmup(deps, targets, path)?;
                Ok(None)
            }
        }
    }

    fn build_fetch_proof_request<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<HttpRequest, SyncError> {
        validate_path_segment(&self.document_id, "documentId")?;
        let cp_hash = get_document_projection(deps.storage, &self.local_id)
            .ok()
            .flatten()
            .and_then(|p| p.organization_id)
            .and_then(|org_id| {
                get_access_manifest_checkpoint(deps.storage, "document", &org_id, &self.document_id)
                    .ok()
                    .flatten()
            })
            .map(|cp| cp.manifest_hash)
            .filter(|h| is_sha256_hex(h))
            .or_else(|| {
                get_document(deps.storage, &self.app_kind, &self.local_id)
                    .ok()
                    .flatten()
                    .and_then(|d| d.access_state_hash)
                    .filter(|h| is_sha256_hex(h))
            });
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

    fn try_commit_or_enter_signer_warmup<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        targets: Box<ParsedPurgeTargets>,
        container_projection: Value,
    ) -> Result<bool, SyncError> {
        if find_purge_signer_pk(
            deps.exec.signer_public_keys(),
            &targets.signer_user_id,
            &targets.signer_device_id,
            &targets.signer_fp,
        )
        .is_some()
        {
            self.commit_verified_purge(deps, &targets, &container_projection)?;
            return Ok(true);
        }
        warm_pinned_root_signers_from_storage(deps, std::slice::from_ref(&targets.signer_user_id))?;
        if find_purge_signer_pk(
            deps.exec.signer_public_keys(),
            &targets.signer_user_id,
            &targets.signer_device_id,
            &targets.signer_fp,
        )
        .is_some()
        {
            self.commit_verified_purge(deps, &targets, &container_projection)?;
            return Ok(true);
        }
        let attempted = BTreeSet::new();
        let warmup = PeerChainWarmupStep::new(vec![targets.signer_user_id.clone()], &attempted);
        if warmup.is_empty() {
            self.commit_verified_purge(deps, &targets, &container_projection)?;
            return Ok(true);
        }
        self.phase = PurgeRecoveryPhase::WarmPurgeSigner {
            targets,
            container_projection,
            warmup,
            attempted,
        };
        Ok(false)
    }

    fn commit_verified_purge<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        targets: &ParsedPurgeTargets,
        container_projection: &Value,
    ) -> Result<(), SyncError> {
        let signer_pk = find_purge_signer_pk(
            deps.exec.signer_public_keys(),
            &targets.signer_user_id,
            &targets.signer_device_id,
            &targets.signer_fp,
        )
        .ok_or_else(|| {
            SyncError::Crypto(format!(
                "missing trusted signer public key for purge signer {}/{}/{}",
                targets.signer_user_id, targets.signer_device_id, targets.signer_fp
            ))
        })?;
        let verified_path = extract_verified_container_path_json(container_projection)?;
        let policies = build_optional_policies(deps.exec.group_policies());
        let _ = verify_and_commit_document_purge_proof_with_mode(
            deps.storage,
            &targets.proof,
            &self.document_id,
            &targets.organization_id,
            signer_pk,
            &verified_path,
            policies.as_ref(),
            None,
            &self.app_kind,
            deps.env.now_iso,
            DocumentPurgeLocalMode::AutoTeardownCleanOrDetachDirty,
        )?;
        deps.exec.remove_verified_doc_projection(&self.document_id);
        Ok(())
    }
}

/// The folder path that `proof` carries, if each head on it is the one that
/// this device last verified for that folder: a head's hash commits to its state.
fn pinned_purge_path<S: StoragePort + ?Sized>(
    storage: &mut S,
    proof: &Value,
) -> Result<Option<Value>, SyncError> {
    let Some(bundles) = proof
        .get("authorizingContainerPath")
        .and_then(Value::as_array)
    else {
        return Ok(None);
    };
    let mut path = Vec::with_capacity(bundles.len());
    for bundle in bundles {
        let Some(state) = bundle.get("state") else {
            return Ok(None);
        };
        let head = derive_container_manifest_from_state(state)?;
        let pinned = get_access_manifest_checkpoint(
            storage,
            "container",
            req_field(&head.state, "organizationId", "purge path state")?,
            req_field(&head.state, "containerId", "purge path state")?,
        )?;
        if pinned.is_none_or(|pin| pin.manifest_hash != head.manifest_hash) {
            return Ok(None);
        }
        path.push(json!({ "manifestHash": head.manifest_hash, "state": head.state }));
    }
    Ok(Some(json!({ "path": path })))
}

fn extract_purge_targets(proof: Value) -> Result<ParsedPurgeTargets, SyncError> {
    let raw_event = proof
        .get("purgeEvent")
        .and_then(|p| p.get("event"))
        .ok_or_else(|| SyncError::protocol("purge proof missing purgeEvent.event"))?;
    let signer_user_id = req_field(raw_event, "signerUserId", "purge event")?.to_owned();
    let signer_device_id = req_field(raw_event, "signerDeviceId", "purge event")?.to_owned();
    let signer_fp = req_field(raw_event, "signerKeyFingerprint", "purge event")?.to_owned();
    let doc_state = proof
        .get("documentManifest")
        .and_then(|m| m.get("state"))
        .ok_or_else(|| SyncError::protocol("purge proof missing documentManifest.state"))?;
    let organization_id =
        req_field(doc_state, "organizationId", "purge documentManifest.state")?.to_owned();
    let linked = doc_state
        .get("linkedContainerIds")
        .and_then(Value::as_array)
        .filter(|a| a.len() == 1)
        .ok_or_else(|| {
            SyncError::protocol("purge proof requires exactly one linked container id")
        })?;
    let container_id = linked
        .first()
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::protocol("purge proof linkedContainerIds[0] invalid"))?
        .to_owned();
    Ok(ParsedPurgeTargets {
        proof,
        organization_id,
        container_id,
        signer_user_id,
        signer_device_id,
        signer_fp,
    })
}

fn find_purge_signer_pk<'a>(
    signers: &'a WriterKeyMap,
    user_id: &str,
    device_id: &str,
    fp: &str,
) -> Option<&'a [u8]> {
    if let Some(pk) = signers.get(&WriterKeyIdentity::new(user_id, device_id, fp)) {
        return Some(pk.as_slice());
    }
    match parse_artifact_signer(device_id) {
        ArtifactSigner::Root => signers
            .get(&WriterKeyIdentity::new(user_id, "root", fp))
            .or_else(|| {
                signers.get(&WriterKeyIdentity::new(
                    user_id,
                    &format!("signing-key:{fp}"),
                    fp,
                ))
            })
            .map(Vec::as_slice),
        ArtifactSigner::Device {
            device_id: bare, ..
        } => signers
            .get(&WriterKeyIdentity::new(user_id, bare, fp))
            .map(Vec::as_slice),
    }
}
