//! Resumable removed-attachment-slot detach reconciliation sub-machine
//! ([`DetachRemovedSlotsStep`]) for [`super::step_attach::AttachmentSyncStepMachine`].

use std::collections::{BTreeSet, VecDeque};
use std::fmt;

use serde_json::{Map, Value};
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::document_runtime::restore_attachment_slots;
use tearleads_client::repos::waiting_moves::OutgoingWrites;
use tearleads_client::subsystems::documents::{
    RemovedSlotDetachEvent, RemovedSlotDetachState, RemovedSlotSightingWrite,
    transition_removed_slot_detach,
};
use tearleads_core::canonical::StringMap;

use super::attachments::{
    AttachmentAccessMaterial, AttachmentEventSignInput, AttachmentEventSigner,
    BlobAttachmentSummaryWire, MAX_ACCESS_STATE_REFRESHES, is_attachment_access_state_stale,
    is_attachment_document_changed, parse_document_attachments_list,
    sign_blob_attachment_detach_event, verify_blob_attachment_detach_ack,
};
use super::document_write::random_uuid_v4;
use super::executor_attach_detach::persist_detach_sighting_writes;
use super::executor_keys::build_attachment_access_material;
use super::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
    require_incoming_response,
};
use super::step_projection::FetchVerifiedProjectionStep;
use super::{SyncError, validate_path_segment};

#[path = "step_attach_detach_document.rs"]
mod document;

use document::read_document;

struct DetachWorkState {
    app_kind: String,
    vv: String,
    cursor: Option<String>,
    initial_org: String,
    access: AttachmentAccessMaterial,
    slot_states: StringMap<RemovedSlotDetachState>,
    sighting_writes: Vec<(String, RemovedSlotSightingWrite)>,
    active_by_slot: StringMap<BlobAttachmentSummaryWire>,
    queue: VecDeque<String>,
    current: Option<(
        String,
        RemovedSlotDetachState,
        BlobAttachmentSummaryWire,
        u32,
    )>,
}

enum DetachPhase {
    Init,
    AwaitBindings(Box<DetachWorkState>),
    DriveSlots(Box<DetachWorkState>),
    AwaitDetachPost(Box<DetachWorkState>),
    RefreshAccess {
        state: Box<DetachWorkState>,
        sub: Box<FetchVerifiedProjectionStep>,
    },
    Done,
}

/// Resumable sub-machine reconciling removed attachment slots against server bindings.
pub(super) struct DetachRemovedSlotsStep {
    local_id: String,
    document_id: String,
    doc_projection: Value,
    access: AttachmentAccessMaterial,
    /// Whether a move that began during the uploads holds the removals back.
    pub(super) outgoing: OutgoingWrites,
    phase: DetachPhase,
}

impl fmt::Debug for DetachRemovedSlotsStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DetachRemovedSlotsStep")
            .field("local_id", &self.local_id)
            .field("document_id", &self.document_id)
            .finish_non_exhaustive()
    }
}

impl DetachRemovedSlotsStep {
    #[must_use]
    pub(super) fn new(
        local_id: String,
        document_id: String,
        doc_projection: Value,
        access: AttachmentAccessMaterial,
    ) -> Self {
        Self {
            local_id,
            document_id,
            doc_projection,
            access,
            outgoing: OutgoingWrites::Send,
            phase: DetachPhase::Init,
        }
    }

    #[inline(never)]
    pub(super) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        loop {
            match std::mem::replace(&mut self.phase, DetachPhase::Done) {
                DetachPhase::Init => {
                    let Some(req) = self.start_detach(deps)? else {
                        return Ok(SyncStepProgress::Done(std::mem::take(
                            &mut self.doc_projection,
                        )));
                    };
                    return Ok(SyncStepProgress::NeedHttp(req));
                }
                DetachPhase::AwaitBindings(mut state) => {
                    let raw = require_incoming_response(incoming.take(), "detach_list_bindings")?;
                    let resp = match decode_step_json_response(raw) {
                        Ok(val) => val,
                        Err(err) => {
                            deps.exec
                                .restore_removed_slot_states(&self.document_id, state.slot_states);
                            return Err(err);
                        }
                    };
                    let bindings = match parse_document_attachments_list(&resp) {
                        Ok(list) => list,
                        Err(err) => {
                            deps.exec
                                .restore_removed_slot_states(&self.document_id, state.slot_states);
                            return Err(err);
                        }
                    };
                    state.active_by_slot =
                        StringMap::from_pairs(bindings.into_iter().map(|b| (b.slot_id.clone(), b)));
                    state.queue = state.slot_states.keys().cloned().collect();
                    self.phase = DetachPhase::DriveSlots(state);
                }
                DetachPhase::DriveSlots(state) => {
                    if let Some(req) = self.drive_slots(deps, state)? {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                    return Ok(SyncStepProgress::Done(std::mem::take(
                        &mut self.doc_projection,
                    )));
                }
                DetachPhase::AwaitDetachPost(state) => {
                    let raw = require_incoming_response(incoming.take(), "detach_post")?;
                    self.handle_detach_post(deps, state, raw)?;
                }
                DetachPhase::RefreshAccess { state, sub } => {
                    if let Some(req) =
                        self.handle_refresh_access(deps, state, sub, incoming.take(), warmed_users)?
                    {
                        return Ok(SyncStepProgress::NeedHttp(req));
                    }
                }
                DetachPhase::Done => {
                    return Ok(SyncStepProgress::Done(std::mem::take(
                        &mut self.doc_projection,
                    )));
                }
            }
        }
    }

    fn handle_detach_post<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut state: Box<DetachWorkState>,
        raw: Result<HttpResponse, PortError>,
    ) -> Result<(), SyncError> {
        let Some((slot_id, cur_state, binding, access_refreshes)) = state.current.take() else {
            deps.exec
                .restore_removed_slot_states(&self.document_id, state.slot_states);
            return Err(SyncError::protocol(
                "missing active detach slot on post response",
            ));
        };
        match decode_step_json_response(raw) {
            Ok(resp) => {
                if let Err(err) = verify_blob_attachment_detach_ack(
                    &resp,
                    &binding.blob_id,
                    &binding.binding_id,
                    &self.document_id,
                    &slot_id,
                ) {
                    deps.exec
                        .restore_removed_slot_states(&self.document_id, state.slot_states);
                    return Err(err);
                }
                let (next, write, _) =
                    transition_removed_slot_detach(cur_state, RemovedSlotDetachEvent::Settled);
                let _ = state.slot_states.insert(slot_id.clone(), next);
                state.sighting_writes.push((slot_id, write));
                self.phase = DetachPhase::DriveSlots(state);
                Ok(())
            }
            Err(ref err) if is_attachment_document_changed(err) => {
                let (next, write, _) = transition_removed_slot_detach(
                    cur_state,
                    RemovedSlotDetachEvent::DetachRefused {
                        binding_id: binding.binding_id,
                        version_vector: state.vv.clone(),
                    },
                );
                let _ = state.slot_states.insert(slot_id.clone(), next);
                state.sighting_writes.push((slot_id, write));
                self.phase = DetachPhase::DriveSlots(state);
                Ok(())
            }
            Err(ref err)
                if is_attachment_access_state_stale(err)
                    && access_refreshes < MAX_ACCESS_STATE_REFRESHES =>
            {
                state.current = Some((
                    slot_id,
                    cur_state,
                    binding,
                    access_refreshes.saturating_add(1),
                ));
                self.phase = DetachPhase::RefreshAccess {
                    state,
                    sub: Box::new(FetchVerifiedProjectionStep::document(
                        self.document_id.clone(),
                    )),
                };
                Ok(())
            }
            Err(err) => {
                deps.exec
                    .restore_removed_slot_states(&self.document_id, state.slot_states);
                Err(err)
            }
        }
    }

    fn handle_refresh_access<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut state: Box<DetachWorkState>,
        mut sub: Box<FetchVerifiedProjectionStep>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut BTreeSet<String>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match sub.step(deps, incoming, warmed_users) {
            Ok(SyncStepProgress::NeedHttp(req)) => {
                self.phase = DetachPhase::RefreshAccess { state, sub };
                Ok(Some(req))
            }
            Ok(SyncStepProgress::Done(refreshed)) => {
                let new_access =
                    match build_attachment_access_material(&refreshed, &self.document_id).and_then(
                        |access| {
                            (access.organization_id == state.initial_org)
                        .then_some(access)
                        .ok_or_else(|| {
                            SyncError::crypto(
                                "detach document organization changed across projection refresh",
                            )
                        })
                        },
                    ) {
                        Ok(a) => a,
                        Err(err) => {
                            deps.exec
                                .restore_removed_slot_states(&self.document_id, state.slot_states);
                            return Err(err);
                        }
                    };
                self.doc_projection = refreshed;
                state.access = new_access;
                let slot_id = state.current.as_ref().map(|(slot_id, ..)| slot_id.clone());
                let request = match slot_id {
                    Some(slot_id) => {
                        self.still_removed(deps, &mut state, &slot_id)
                            .and_then(|removed| {
                                removed
                                    .then(|| self.sign_and_build_detach(deps, &mut state))
                                    .transpose()
                            })
                    }
                    None => Err(SyncError::protocol("missing active detach slot")),
                };
                let req = match request {
                    Ok(Some(req)) => req,
                    Ok(None) => {
                        state.current = None;
                        self.phase = DetachPhase::DriveSlots(state);
                        return Ok(None);
                    }
                    Err(err) => {
                        deps.exec
                            .restore_removed_slot_states(&self.document_id, state.slot_states);
                        return Err(err);
                    }
                };
                self.phase = DetachPhase::AwaitDetachPost(state);
                Ok(Some(req))
            }
            Err(err) => {
                deps.exec
                    .restore_removed_slot_states(&self.document_id, state.slot_states);
                Err(err)
            }
        }
    }

    fn start_detach<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let app_kind = deps.exec.default_app_kind().to_owned();
        let persisted_slots =
            restore_attachment_slots(deps.storage, &app_kind, &self.local_id, &self.document_id)?;
        if !deps.exec.has_removed_slot_states(&self.document_id) && persisted_slots.is_empty() {
            return Ok(None);
        }
        let document = read_document(deps, &app_kind, &self.local_id, &self.document_id)?;
        let mut slot_states = deps
            .exec
            .take_removed_slot_states(&self.document_id)
            .unwrap_or_default();
        // A slot that somebody restored is not removed any more, and a settled one
        // starts anew from its stored sighting.
        slot_states.retain(|slot_id, state| {
            *state != RemovedSlotDetachState::None && !document.live_slot_ids.contains(slot_id)
        });
        for slot_id in persisted_slots {
            if !document.live_slot_ids.contains(&slot_id) && !slot_states.contains_key(&slot_id) {
                let _ = slot_states.insert(slot_id, RemovedSlotDetachState::Seen);
            }
        }
        if slot_states.is_empty() || self.removals_wait_for_move(deps)? {
            deps.exec
                .restore_removed_slot_states(&self.document_id, slot_states);
            return Ok(None);
        }
        let initial_org = self.access.organization_id.clone();
        validate_path_segment(&self.document_id, "documentId")?;
        let req = deps.env.build_json_request(
            HttpMethod::Get,
            &format!("/documents/{}/attachments", self.document_id),
            None,
            true,
        )?;
        self.phase = DetachPhase::AwaitBindings(Box::new(DetachWorkState {
            app_kind,
            vv: document.vv,
            cursor: document.cursor,
            initial_org,
            access: self.access.clone(),
            slot_states,
            sighting_writes: Vec::new(),
            active_by_slot: StringMap::new(),
            queue: VecDeque::new(),
            current: None,
        }));
        Ok(Some(req))
    }

    fn drive_slots<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut state: Box<DetachWorkState>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        while let Some(slot_id) = state.queue.pop_front() {
            let Some(cur_state) = state.slot_states.get(&slot_id).cloned() else {
                continue;
            };
            if cur_state == RemovedSlotDetachState::None {
                continue;
            }
            let Some(binding) = state.active_by_slot.get(&slot_id).cloned() else {
                let (next, write, _) =
                    transition_removed_slot_detach(cur_state, RemovedSlotDetachEvent::Settled);
                let _ = state.slot_states.insert(slot_id.clone(), next);
                state.sighting_writes.push((slot_id, write));
                continue;
            };
            match self.still_removed(deps, &mut state, &slot_id) {
                Ok(true) => {}
                Ok(false) => continue,
                Err(err) => {
                    deps.exec
                        .restore_removed_slot_states(&self.document_id, state.slot_states);
                    return Err(err);
                }
            }
            if let RemovedSlotDetachState::Refused {
                ref binding_id,
                ref version_vector,
            } = cur_state
                && binding_id == &binding.binding_id
                && version_vector == &state.vv
            {
                continue;
            }
            state.current = Some((slot_id, cur_state, binding, 0));
            let req = match self.sign_and_build_detach(deps, &mut state) {
                Ok(r) => r,
                Err(err) => {
                    deps.exec
                        .restore_removed_slot_states(&self.document_id, state.slot_states);
                    return Err(err);
                }
            };
            self.phase = DetachPhase::AwaitDetachPost(state);
            return Ok(Some(req));
        }
        deps.exec
            .restore_removed_slot_states(&self.document_id, state.slot_states);
        persist_detach_sighting_writes(
            deps.storage,
            &state.app_kind,
            &self.local_id,
            &self.document_id,
            &state.sighting_writes,
            deps.env.now_iso,
        )?;
        Ok(None)
    }

    fn sign_and_build_detach<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
        state: &mut DetachWorkState,
    ) -> Result<HttpRequest, SyncError> {
        let (slot_id, _, binding, _) = state
            .current
            .as_ref()
            .ok_or_else(|| SyncError::protocol("missing active detach slot"))?;
        let event_id = random_uuid_v4(deps.rng)?;
        let author = deps.exec.author();
        let signer = AttachmentEventSigner {
            signer_user_id: &author.signer_user_id,
            signer_device_id: &author.signer_device_id,
            signer_public_key: &author.signer_public_key,
            signer_secret_key: &author.signer_secret_key,
        };
        let signed_ev = sign_blob_attachment_detach_event(
            deps.rng,
            &signer,
            &AttachmentEventSignInput {
                event_id: &event_id,
                organization_id: &state.access.organization_id,
                binding_id: &binding.binding_id,
                blob_id: &binding.blob_id,
                document_id: &self.document_id,
                slot_id,
                document_manifest_hash: &state.access.document_manifest_hash,
                authorizing_container_manifest_hashes: &state
                    .access
                    .authorizing_container_manifest_hashes,
                signed_at: deps.env.now_iso,
            },
        )?;
        let mut req_map = Map::new();
        req_map.insert("event".to_owned(), signed_ev.event_json);
        req_map.insert("body".to_owned(), signed_ev.body_json);
        req_map.insert(
            "authorizingContainerPathRefs".to_owned(),
            state.access.authorizing_container_path_refs.clone(),
        );
        req_map.insert(
            "documentVersionVector".to_owned(),
            Value::String(state.vv.clone()),
        );
        if let Some(ref cursor) = state.cursor {
            req_map.insert(
                "processedThroughUpdateId".to_owned(),
                Value::String(cursor.clone()),
            );
        }
        validate_path_segment(&binding.blob_id, "blobId")?;
        validate_path_segment(&binding.binding_id, "bindingId")?;
        let path = format!(
            "/blobs/{}/attachment-bindings/{}/detach",
            binding.blob_id, binding.binding_id
        );
        let body_val = Value::Object(req_map);
        deps.env
            .build_json_request(HttpMethod::Post, &path, Some(&body_val), true)
    }
}

#[cfg(test)]
#[path = "step_attach_detach_answer_tests.rs"]
mod answer_tests;
#[cfg(test)]
#[path = "step_attach_detach_live_slot_tests.rs"]
mod live_slot_tests;
