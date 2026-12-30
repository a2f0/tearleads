//! Resumable step-phase state machine for detached attachment grace-period
//! recovery (`recoverDetachedAttachments`), matching `recoverDetached.ts` and
//! `restoreAttachments.ts`.

use std::collections::VecDeque;
use std::fmt;
use tearleads_core::canonical::StringSet;

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpResponse, PortError};
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;

use crate::sync::attachments::{
    BlobAttachmentSummaryWire, BlobDownloadDescriptorWire, DocumentAttachmentSlotIntent,
    RecoverableBlobAttachmentSummaryWire, parse_recoverable_document_attachments_list,
};
use crate::sync::documents::document_stale_heal_support::req_field;
use crate::sync::documents::document_sync_wire::DocumentWriteAuthorizationEvidence;
use crate::sync::runner::executor_peer_warmup::PeerChainWarmupStep;
use crate::sync::steps::attach::step_attach_hydrate_download::{
    BlobDownloadMode, HydrateDownloadLimits,
};
use crate::sync::steps::attach::step_attach_recover_support::{
    RecoverablePageCursor, build_recoverable_page_path, is_fatal_recovery_error,
    maybe_record_candidate_incident, persist_recovered_attachment_slot,
    try_read_verified_local_blob,
};
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};
use crate::sync::steps::step_key_logs::HydrateContainerKeksStep;
use crate::sync::{SyncError, is_sha256_hex, validate_path_segment};

/// Target attachment descriptor requested for detached recovery.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecoverDetachedTargetSlot {
    /// Attachment slot ID.
    pub slot_id: String,
    /// Original attachment filename.
    pub name: String,
    /// Optional MIME type.
    pub mime_type: Option<String>,
    /// Expected plaintext byte length.
    pub byte_length: u64,
    /// Expected lowercase 64-hex plaintext SHA-256.
    pub content_sha256: String,
}

/// Origin from which a detached attachment's verified plaintext was recovered.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecoverDetachedSource {
    /// Verified plaintext was still present in the local encrypted blob store.
    Local,
    /// Verified plaintext was recovered from the API's detached retention window.
    Remote,
}

/// One attachment slot successfully recovered and queued for fresh re-upload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecoveredDetachedAttachment {
    /// Attachment slot ID.
    pub slot_id: String,
    /// Local encrypted blob storage key (`blob-local-<contentSha256>`).
    pub storage_key: String,
    /// Local vs remote recovery source.
    pub source: RecoverDetachedSource,
    /// Historical server blob ID when recovered remotely (`None` when local).
    pub source_blob_id: Option<String>,
}

/// Final outcome returned when [`RecoverDetachedAttachmentsStepMachine`] finishes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecoverDetachedAttachmentsResult {
    /// Recovered slots (each persisted locally and queued in `document_pending_attachments`).
    pub recovered: Vec<RecoveredDetachedAttachment>,
    /// Requested slots that could not be recovered locally or from the grace period.
    pub unrecovered_slot_ids: Vec<String>,
}

pub(in crate::sync) struct ActiveSlotScan {
    pub(in crate::sync) target: RecoverDetachedTargetSlot,
    pub(in crate::sync) page_index: usize,
    pub(in crate::sync) cursor: Option<RecoverablePageCursor>,
    pub(in crate::sync) next_cursor: Option<RecoverablePageCursor>,
    pub(in crate::sync) tried_blob_ids: StringSet,
    pub(in crate::sync) candidates: VecDeque<RecoverableBlobAttachmentSummaryWire>,
}

pub(in crate::sync) struct RecoveryWorkState {
    pub(in crate::sync) organization_id: String,
    pub(in crate::sync) doc_projection: Value,
    pub(in crate::sync) remaining_slots: VecDeque<RecoverDetachedTargetSlot>,
    pub(in crate::sync) active: Option<ActiveSlotScan>,
}

pub(in crate::sync) enum RecoverPhase {
    Init,
    FetchProjection {
        remaining_slots: VecDeque<RecoverDetachedTargetSlot>,
        sub: Box<FetchVerifiedProjectionStep>,
    },
    HydrateHistoryKeks {
        remaining_slots: VecDeque<RecoverDetachedTargetSlot>,
        doc_projection: Value,
        sub: Box<HydrateContainerKeksStep>,
    },
    DriveSlot(Box<RecoveryWorkState>),
    AwaitRecoverablePage(Box<RecoveryWorkState>),
    DriveCandidates(Box<RecoveryWorkState>),
    WarmCandidatePeers {
        state: Box<RecoveryWorkState>,
        candidate: Box<BlobAttachmentSummaryWire>,
        warmup: PeerChainWarmupStep,
    },
    AwaitDownloadDescriptor {
        state: Box<RecoveryWorkState>,
        candidate: Box<BlobAttachmentSummaryWire>,
        doc_auth: Box<DocumentWriteAuthorizationEvidence>,
        slot_intent: DocumentAttachmentSlotIntent,
    },
    AwaitDownloadBytes {
        state: Box<RecoveryWorkState>,
        candidate: Box<BlobAttachmentSummaryWire>,
        doc_auth: Box<DocumentWriteAuthorizationEvidence>,
        slot_intent: DocumentAttachmentSlotIntent,
        desc: BlobDownloadDescriptorWire,
        mode: BlobDownloadMode,
    },
    Done,
}

/// Resumable step-phase state machine recovering detached document attachments
/// from local storage or the server's grace-period retention endpoints.
pub struct RecoverDetachedAttachmentsStepMachine {
    pub(in crate::sync) local_id: String,
    pub(in crate::sync) document_id: String,
    targets: Vec<RecoverDetachedTargetSlot>,
    pub(in crate::sync) warmed_users: StringSet,
    pub(in crate::sync) limits: HydrateDownloadLimits,
    pub(in crate::sync) recovered: Vec<RecoveredDetachedAttachment>,
    pub(in crate::sync) unrecovered_slot_ids: Vec<String>,
    pub(in crate::sync) phase: RecoverPhase,
}

impl fmt::Debug for RecoverDetachedAttachmentsStepMachine {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RecoverDetachedAttachmentsStepMachine")
            .field("local_id", &self.local_id)
            .field("document_id", &self.document_id)
            .field("target_count", &self.targets.len())
            .finish_non_exhaustive()
    }
}

impl RecoverDetachedAttachmentsStepMachine {
    /// Creates a new resumable detached-attachment recovery machine.
    #[must_use]
    pub fn new(
        local_id: impl Into<String>,
        document_id: impl Into<String>,
        targets: Vec<RecoverDetachedTargetSlot>,
    ) -> Self {
        Self {
            local_id: local_id.into(),
            document_id: document_id.into(),
            targets,
            warmed_users: StringSet::new(),
            limits: HydrateDownloadLimits::default(),
            recovered: Vec::new(),
            unrecovered_slot_ids: Vec::new(),
            phase: RecoverPhase::Init,
        }
    }

    /// Configures the upper bound in bytes for total downloaded blob size.
    #[must_use]
    pub const fn with_max_download_bytes(mut self, max_bytes: u64) -> Self {
        self.limits.max_download_bytes = Some(max_bytes);
        self
    }

    /// Configures the upper bound in bytes for unranged single-GET API blob downloads.
    #[must_use]
    pub const fn with_max_unranged_download_bytes(mut self, max_bytes: u64) -> Self {
        self.limits.unranged_byte_cap = Some(max_bytes);
        self
    }

    /// Configures the per-request byte chunk size for ranged signed-URL downloads.
    #[must_use]
    pub const fn with_range_chunk_bytes(mut self, chunk_bytes: u64) -> Self {
        self.limits.range_chunk_bytes = if chunk_bytes == 0 { 1 } else { chunk_bytes };
        self
    }

    /// Advances recovery until the next HTTP boundary or completion.
    ///
    /// # Errors
    /// Returns [`SyncError`] on purge refusal, invalid inputs, projection/list
    /// failure, or local SQLite storage failure.
    pub fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<RecoverDetachedAttachmentsResult>, SyncError> {
        loop {
            if let Some(progress) = self.step_phase(deps, incoming.take())? {
                return Ok(progress);
            }
        }
    }

    fn finish_result(&mut self) -> RecoverDetachedAttachmentsResult {
        RecoverDetachedAttachmentsResult {
            recovered: std::mem::take(&mut self.recovered),
            unrecovered_slot_ids: std::mem::take(&mut self.unrecovered_slot_ids),
        }
    }

    pub(in crate::sync) fn skip_candidate_on_error<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        state: Box<RecoveryWorkState>,
        blob_id: &str,
        err: SyncError,
    ) -> Result<Option<SyncStepProgress<RecoverDetachedAttachmentsResult>>, SyncError> {
        if is_fatal_recovery_error(&err) {
            return Err(err);
        }
        maybe_record_candidate_incident(deps, &state.organization_id, blob_id, &err);
        self.phase = RecoverPhase::DriveCandidates(state);
        Ok(None)
    }

    fn step_phase<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<SyncStepProgress<RecoverDetachedAttachmentsResult>>, SyncError> {
        match std::mem::replace(&mut self.phase, RecoverPhase::Done) {
            RecoverPhase::Init => self.step_init(deps),
            RecoverPhase::FetchProjection {
                remaining_slots,
                sub,
            } => self.step_fetch_projection(deps, remaining_slots, sub, incoming),
            RecoverPhase::HydrateHistoryKeks {
                remaining_slots,
                doc_projection,
                sub,
            } => self.step_hydrate_keks(deps, remaining_slots, doc_projection, sub, incoming),
            RecoverPhase::DriveSlot(state) => self.step_drive_slot(deps, state),
            RecoverPhase::AwaitRecoverablePage(state) => self.step_await_page(state, incoming),
            RecoverPhase::DriveCandidates(state) => self.step_drive_candidates(deps, state),
            RecoverPhase::WarmCandidatePeers {
                state,
                candidate,
                mut warmup,
            } => match warmup.step(deps, incoming, &mut self.warmed_users) {
                Ok(SyncStepProgress::NeedHttp(req)) => {
                    self.phase = RecoverPhase::WarmCandidatePeers {
                        state,
                        candidate,
                        warmup,
                    };
                    Ok(Some(SyncStepProgress::NeedHttp(req)))
                }
                Ok(SyncStepProgress::Done(())) => {
                    let held = warmup.take_held();
                    Ok(self
                        .verify_and_request_candidate(deps, state, *candidate, held)?
                        .map(SyncStepProgress::NeedHttp))
                }
                Err(err) => self.skip_candidate_on_error(deps, state, &candidate.blob_id, err),
            },
            RecoverPhase::AwaitDownloadDescriptor {
                state,
                candidate,
                doc_auth,
                slot_intent,
            } => self.step_download_descriptor(
                deps,
                state,
                candidate,
                doc_auth,
                slot_intent,
                incoming,
            ),
            RecoverPhase::AwaitDownloadBytes {
                state,
                candidate,
                doc_auth,
                slot_intent,
                desc,
                mode,
            } => self.step_download_bytes(
                deps,
                state,
                candidate,
                doc_auth,
                slot_intent,
                desc,
                mode,
                incoming,
            ),
            RecoverPhase::Done => Ok(Some(SyncStepProgress::Done(self.finish_result()))),
        }
    }

    fn step_fetch_projection<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        remaining_slots: VecDeque<RecoverDetachedTargetSlot>,
        mut sub: Box<FetchVerifiedProjectionStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<SyncStepProgress<RecoverDetachedAttachmentsResult>>, SyncError> {
        match sub.step(deps, incoming, &mut self.warmed_users)? {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = RecoverPhase::FetchProjection {
                    remaining_slots,
                    sub,
                };
                Ok(Some(SyncStepProgress::NeedHttp(req)))
            }
            SyncStepProgress::Done(doc_projection) => {
                let sub = Box::new(HydrateContainerKeksStep::new(
                    doc_projection.clone(),
                    true,
                    false,
                ));
                self.phase = RecoverPhase::HydrateHistoryKeks {
                    remaining_slots,
                    doc_projection,
                    sub,
                };
                Ok(None)
            }
        }
    }

    fn step_hydrate_keks<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        remaining_slots: VecDeque<RecoverDetachedTargetSlot>,
        doc_projection: Value,
        mut sub: Box<HydrateContainerKeksStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<SyncStepProgress<RecoverDetachedAttachmentsResult>>, SyncError> {
        match sub.step(deps, incoming)? {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = RecoverPhase::HydrateHistoryKeks {
                    remaining_slots,
                    doc_projection,
                    sub,
                };
                Ok(Some(SyncStepProgress::NeedHttp(req)))
            }
            SyncStepProgress::Done(()) => {
                let state_obj = doc_projection
                    .get("documentManifest")
                    .and_then(|m| m.get("state"))
                    .ok_or_else(|| SyncError::protocol("documentManifest missing state"))?;
                let organization_id =
                    req_field(state_obj, "organizationId", "documentManifest.state")?.to_owned();
                self.phase = RecoverPhase::DriveSlot(Box::new(RecoveryWorkState {
                    organization_id,
                    doc_projection,
                    remaining_slots,
                    active: None,
                }));
                Ok(None)
            }
        }
    }

    fn step_init<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<Option<SyncStepProgress<RecoverDetachedAttachmentsResult>>, SyncError> {
        validate_path_segment(&self.document_id, "documentId")?;
        if get_document_purge_checkpoint(deps.storage, &self.document_id)?.is_some() {
            return Err(SyncError::Protocol(format!(
                "refusing detached attachment recovery for terminally purged document {}",
                self.document_id
            )));
        }
        let targets = std::mem::take(&mut self.targets);
        let mut remote_slots = VecDeque::new();
        for target in targets {
            if target.slot_id.is_empty() || !is_sha256_hex(&target.content_sha256) {
                return Err(SyncError::protocol(
                    "recoverDetachedAttachments target requires non-empty slotId and 64-hex contentSha256",
                ));
            }
            if let Some(local_bytes) = try_read_verified_local_blob(deps, &self.local_id, &target)?
            {
                let storage_key =
                    persist_recovered_attachment_slot(deps, &self.local_id, &target, &local_bytes)?;
                self.recovered.push(RecoveredDetachedAttachment {
                    slot_id: target.slot_id,
                    storage_key,
                    source: RecoverDetachedSource::Local,
                    source_blob_id: None,
                });
            } else {
                remote_slots.push_back(target);
            }
        }
        if remote_slots.is_empty() {
            return Ok(Some(SyncStepProgress::Done(self.finish_result())));
        }
        if let Some(proj) = deps
            .exec
            .cached_document_projection(deps.storage, &self.document_id)?
        {
            self.phase = RecoverPhase::HydrateHistoryKeks {
                remaining_slots: remote_slots,
                sub: Box::new(HydrateContainerKeksStep::new(proj.clone(), true, false)),
                doc_projection: proj,
            };
        } else {
            self.phase = RecoverPhase::FetchProjection {
                remaining_slots: remote_slots,
                sub: Box::new(FetchVerifiedProjectionStep::document(
                    self.document_id.clone(),
                )),
            };
        }
        Ok(None)
    }

    fn step_drive_slot<P: StepPorts>(
        &mut self,
        deps: &StepRuntimeDeps<'_, P>,
        mut state: Box<RecoveryWorkState>,
    ) -> Result<Option<SyncStepProgress<RecoverDetachedAttachmentsResult>>, SyncError> {
        let Some(target) = state.remaining_slots.pop_front() else {
            return Ok(Some(SyncStepProgress::Done(self.finish_result())));
        };
        let path = build_recoverable_page_path(&self.document_id, &target.slot_id, None)?;
        let req = deps
            .env
            .build_json_request(HttpMethod::Get, &path, None, true)?;
        state.active = Some(ActiveSlotScan {
            target,
            page_index: 0,
            cursor: None,
            next_cursor: None,
            tried_blob_ids: StringSet::new(),
            candidates: VecDeque::new(),
        });
        self.phase = RecoverPhase::AwaitRecoverablePage(state);
        Ok(Some(SyncStepProgress::NeedHttp(req)))
    }

    fn step_await_page(
        &mut self,
        mut state: Box<RecoveryWorkState>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<SyncStepProgress<RecoverDetachedAttachmentsResult>>, SyncError> {
        let raw = require_incoming_response(incoming, "recover_list_bindings")?;
        let page = parse_recoverable_document_attachments_list(&decode_step_json_response(raw)?)?;
        let Some(ref mut active) = state.active else {
            return Err(SyncError::protocol("missing active slot during recovery"));
        };
        if page.is_empty() {
            self.unrecovered_slot_ids
                .push(active.target.slot_id.clone());
            state.active = None;
            self.phase = RecoverPhase::DriveSlot(state);
            return Ok(None);
        }
        active.next_cursor = page.last().and_then(|last| {
            let repeated = active
                .cursor
                .as_ref()
                .is_some_and(|prev| prev.after_binding_id == last.summary.binding_id);
            (!repeated).then(|| RecoverablePageCursor {
                after_binding_id: last.summary.binding_id.clone(),
                before_detached_at: last.detached_at.clone(),
            })
        });
        active.candidates = page.into_iter().collect();
        self.phase = RecoverPhase::DriveCandidates(state);
        Ok(None)
    }
}
