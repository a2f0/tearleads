//! Outgoing document push preparation, stale-heal DEK sealing, and HTTP push
//! response settlement helpers for [`super::step_doc::DocumentSyncStepMachine`].

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::history::DocumentHistoryUpdate;
use zeroize::Zeroizing;

use super::SyncError;
use super::crypto_dek::unwrap_document_dek_from_targets;
use super::crypto_dek_seal::DocumentDekKeyringEntryInput;
use super::document_push::{
    DocumentPushOutcome, DocumentPushRequest, SentUpdateMeta, build_push_body,
    encrypt_outgoing_batch, handle_push_conflict, settle_push_success,
};
use super::document_stale_heal::{ResolvedStaleHealMaterial, finish_stale_heal_with_prior_entries};
use super::document_stale_heal_seal::{
    build_authorizing_path_refs, build_refreshed_frontier, collect_authorizing_manifest_hashes,
    extract_doc_org_id,
};
use super::document_stale_heal_support::{
    collect_document_container_keks, req_field, verified_link_set_manifest_hash,
};
use super::document_sync_wire::{DocumentPullFrontier, DocumentSyncConflictKind};
use super::executor_doc_purge::{read_bundle_epoch, record_sync_failure};
use super::folder_key_currency::assert_linked_folder_keys_current;
use super::mutations::stale_document_folders::StaleDocumentFolders;
use super::step_doc::{DocSyncPhase, DocumentSyncStepMachine, HydratePushKeksState};
use super::step_doc_pull_dek::key_pin::{
    assert_push_bundle_matches_pin, record_pending_self_authored_bundle,
};
use super::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response};

/// Explicit state for auditing server content-key epoch rewinds at most once
/// per sync pass and only against projections fetched from the server.
#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum RewindAuditState {
    /// Current projection came from the local cache; do not audit against pin.
    #[default]
    CachedProjection,
    /// Current projection was fetched live from the server and awaits one audit.
    PendingLiveAudit,
    /// Rewind audit already ran in this sync pass.
    Audited,
}

impl RewindAuditState {
    pub(super) fn note_live_projection(&mut self) {
        if *self == Self::CachedProjection {
            *self = Self::PendingLiveAudit;
        }
    }
}

#[derive(Default, Debug)]
pub(super) struct PushLoopBudget {
    pub(super) rekey_passes: u32,
    pub(super) stale_retries: u32,
    pub(super) epoch_ahead_retried: bool,
    pub(super) rewind_audit: RewindAuditState,
    pub(super) rebase_retries: u32,
    pub(super) conflict_retries: u32,
    pub(super) write_access_checked: bool,
    pub(super) pushed_edit: bool,
    pub(super) name_reads: u32,
}

pub(super) struct PendingPushMeta {
    pub(super) push_frontier: DocumentPullFrontier,
    pub(super) base_projection_epoch: u32,
    pub(super) sent_cursor: Option<String>,
    pub(super) sent_meta: Vec<SentUpdateMeta>,
    pub(super) sent_start_vvs: Vec<String>,
    pub(super) total_queued: usize,
    pub(super) healed: Option<ResolvedStaleHealMaterial>,
    pub(super) after_409_repair: bool,
}

pub(super) struct StaleHealDekFetchState {
    pub(super) base_frontier: DocumentPullFrontier,
    pub(super) sent_cursor: Option<String>,
    pub(super) queued: Vec<DocumentHistoryUpdate>,
    pub(super) after_409_repair: bool,
    pub(super) organization_id: String,
    pub(super) link_set_manifest_hash: String,
    pub(super) expected_target_hash: String,
    pub(super) stale_epoch: u32,
    pub(super) stale_commitment: String,
    pub(super) direct_prior: Option<Zeroizing<[u8; 32]>>,
    pub(super) collected_keks: tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
}

pub(super) fn init_stale_heal_state<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    document_id: &str,
    proj: &Value,
    base_frontier: DocumentPullFrontier,
    sent_cursor: Option<String>,
    queued: Vec<DocumentHistoryUpdate>,
    after_409_repair: bool,
) -> Result<StaleHealDekFetchState, SyncError> {
    let doc_state = proj
        .get("documentManifest")
        .and_then(|m| m.get("state"))
        .ok_or_else(|| SyncError::protocol("documentManifest missing state"))?;
    let organization_id =
        req_field(doc_state, "organizationId", "documentManifest.state")?.to_owned();
    let stale_bundle = proj
        .get("contentKeyBundle")
        .ok_or_else(|| SyncError::protocol("document projection missing contentKeyBundle"))?;
    let kek_targets = proj
        .get("documentKekTargets")
        .ok_or_else(|| SyncError::protocol("document projection missing documentKekTargets"))?;
    let stale_epoch = read_bundle_epoch(proj)?;
    let stale_commitment =
        req_field(stale_bundle, "contentKeyCommitment", "contentKeyBundle")?.to_owned();
    let link_set_manifest_hash = verified_link_set_manifest_hash(proj, kek_targets)?.to_owned();
    let expected_target_hash =
        req_field(kek_targets, "documentKeyTargetHash", "documentKekTargets")?.to_owned();
    let collected_keks = collect_document_container_keks(
        deps.crypto,
        proj,
        deps.exec.caller_keys(),
        deps.exec.known_container_keks(),
    )?;
    let direct_prior = unwrap_document_dek_from_targets(
        document_id,
        stale_epoch,
        &stale_commitment,
        stale_bundle.get("targets").and_then(Value::as_array),
        &collected_keks,
    )?;
    Ok(StaleHealDekFetchState {
        base_frontier,
        sent_cursor,
        queued,
        after_409_repair,
        organization_id,
        link_set_manifest_hash,
        expected_target_hash,
        stale_epoch,
        stale_commitment,
        direct_prior,
        collected_keks,
    })
}

#[allow(clippy::too_many_arguments)]
#[inline(never)]
pub(super) fn build_stale_heal_push_request<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    proj: &Value,
    rekey_passes: u32,
    state: StaleHealDekFetchState,
    prior_entries: &[DocumentDekKeyringEntryInput],
) -> Result<(HttpRequest, PendingPushMeta), SyncError> {
    let healed = finish_stale_heal_with_prior_entries(
        deps.crypto,
        deps.rng,
        proj,
        document_id,
        &state.organization_id,
        &state.link_set_manifest_hash,
        &state.expected_target_hash,
        state.stale_epoch,
        &state.stale_commitment,
        prior_entries,
        &state.collected_keks,
        deps.exec.author(),
        deps.env.now_iso,
    )?;
    let dek = healed.new_dek.clone();
    let epoch = healed.content_key_epoch;
    let (req, meta) = encrypt_and_build_push_request(
        deps,
        app_kind,
        local_id,
        proj,
        rekey_passes,
        &state.base_frontier,
        state.sent_cursor,
        &state.queued,
        dek,
        epoch,
        Some(healed),
        state.after_409_repair,
    )?;
    if let Some(ref healed) = meta.healed {
        record_pending_self_authored_bundle(
            deps.storage,
            app_kind,
            local_id,
            &healed.response_bundle,
        )?;
        deps.exec.remove_verified_doc_projection(document_id);
    }
    Ok((req, meta))
}

pub(super) struct CheckedCurrentDek {
    pub(super) epoch: u32,
    pub(super) dek: Zeroizing<[u8; 32]>,
}

/// Collects container KEKs (when `recollect` is set), verifies that the
/// server's current content-key bundle does not conflict with any local pin,
/// and attempts to unwrap the current document DEK.
pub(super) fn unwrap_checked_current_dek<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    proj: &Value,
    recollect: bool,
) -> Result<Option<CheckedCurrentDek>, SyncError> {
    if recollect {
        let collected = collect_document_container_keks(
            deps.crypto,
            proj,
            deps.exec.caller_keys(),
            deps.exec.known_container_keks(),
        )?;
        for (k, v) in collected {
            let _ = deps.exec.known_container_keks_mut().insert(k, v);
        }
    }
    let bundle = proj
        .get("contentKeyBundle")
        .ok_or_else(|| SyncError::protocol("doc projection missing contentKeyBundle"))?;
    if let Err(err) = assert_push_bundle_matches_pin(
        deps.storage,
        deps.env.api_origin,
        app_kind,
        local_id,
        document_id,
        proj,
        deps.env.now_iso,
    ) {
        deps.exec.remove_verified_doc_projection(document_id);
        return Err(err);
    }
    let epoch = read_bundle_epoch(proj)?;
    let comm = req_field(bundle, "contentKeyCommitment", "contentKeyBundle")?;
    let dek = unwrap_document_dek_from_targets(
        document_id,
        epoch,
        comm,
        bundle.get("targets").and_then(Value::as_array),
        deps.exec.known_container_keks(),
    )?;
    Ok(dek.map(|dek| CheckedCurrentDek { epoch, dek }))
}

#[allow(clippy::too_many_arguments)]
#[inline(never)]
pub(super) fn build_current_dek_push_request<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    proj: &Value,
    rekey_passes: u32,
    base_frontier: &DocumentPullFrontier,
    sent_cursor: Option<String>,
    queued: &[DocumentHistoryUpdate],
    after_409_repair: bool,
    recollect: bool,
) -> Result<(HttpRequest, PendingPushMeta), SyncError> {
    let CheckedCurrentDek { epoch, dek } =
        unwrap_checked_current_dek(deps, app_kind, local_id, document_id, proj, recollect)?
            .ok_or_else(|| SyncError::crypto("unable to unwrap current document DEK"))?;
    encrypt_and_build_push_request(
        deps,
        app_kind,
        local_id,
        proj,
        rekey_passes,
        base_frontier,
        sent_cursor,
        queued,
        dek,
        epoch,
        None,
        after_409_repair,
    )
}

#[allow(clippy::too_many_arguments)]
fn encrypt_and_build_push_request<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    app_kind: &str,
    local_id: &str,
    proj: &Value,
    rekey_passes: u32,
    base_frontier: &DocumentPullFrontier,
    sent_cursor: Option<String>,
    queued: &[DocumentHistoryUpdate],
    dek: Zeroizing<[u8; 32]>,
    epoch: u32,
    healed: Option<ResolvedStaleHealMaterial>,
    after_409_repair: bool,
) -> Result<(HttpRequest, PendingPushMeta), SyncError> {
    let stale = StaleDocumentFolders::of(deps.storage, proj, deps.exec.group_policies())?;
    assert_linked_folder_keys_current(proj, stale)?;
    let base_projection_epoch = read_bundle_epoch(proj)?;
    let doc_org_id = extract_doc_org_id(proj)?;
    let auth_refs = build_authorizing_path_refs(proj)?;
    let dep_hashes = collect_authorizing_manifest_hashes(proj)?;
    let push_frontier = build_refreshed_frontier(base_frontier, proj, epoch)?;
    let author = deps.exec.author();
    let push_req = DocumentPushRequest {
        app_kind,
        local_id,
        organization_id: &doc_org_id,
        frontier: &push_frontier,
        current_dek: dek,
        authorizing_container_path_refs: &auth_refs,
        dependency_manifest_hashes: &dep_hashes,
        writer_user_id: &author.signer_user_id,
        writer_device_id: &author.signer_device_id,
        writer_public_key: &author.signer_public_key,
        writer_secret_key: author.signer_secret_key.clone(),
        content_key_bundle: healed.as_ref().map(|h| &h.request_bundle),
        rekey_only_pass_count: rekey_passes,
        now_iso: deps.env.now_iso,
    };
    let (outgoing_wires, sent_meta) =
        encrypt_outgoing_batch(deps.crypto, deps.rng, &push_req, queued)?;
    let body_val = match build_push_body(&push_req, &outgoing_wires) {
        Ok(val) => val,
        Err(err) => {
            if err.to_string().contains("exceeds 16 MiB ceiling") {
                let _ = record_sync_failure(
                    deps.storage,
                    app_kind,
                    local_id,
                    "payload_too_large",
                    "Document sync update exceeds its data limit",
                    deps.env.now_iso,
                );
            }
            return Err(err);
        }
    };
    let path = format!("/documents/{}/sync", push_frontier.document_id);
    let req = deps
        .env
        .build_json_request(HttpMethod::Post, &path, Some(&body_val), true)?;
    let sent_start_vvs: Vec<String> = outgoing_wires
        .iter()
        .map(|w| w.partial_start_version_vector.clone())
        .collect();
    let meta = PendingPushMeta {
        push_frontier,
        base_projection_epoch,
        sent_cursor,
        sent_meta,
        sent_start_vvs,
        total_queued: queued.len(),
        healed,
        after_409_repair,
    };
    Ok((req, meta))
}

pub(super) fn settle_push_http_response<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    app_kind: &str,
    local_id: &str,
    rekey_passes: u32,
    meta: &PendingPushMeta,
    raw: Result<HttpResponse, PortError>,
) -> Result<DocumentPushOutcome, SyncError> {
    let empty_val = Value::Null;
    let author = deps.exec.author();
    let settle_req = DocumentPushRequest {
        app_kind,
        local_id,
        organization_id: "",
        frontier: &meta.push_frontier,
        current_dek: Zeroizing::new([0_u8; 32]),
        authorizing_container_path_refs: &empty_val,
        dependency_manifest_hashes: &[],
        writer_user_id: &author.signer_user_id,
        writer_device_id: &author.signer_device_id,
        writer_public_key: &author.signer_public_key,
        writer_secret_key: Zeroizing::new(Vec::new()),
        content_key_bundle: None,
        rekey_only_pass_count: rekey_passes,
        now_iso: deps.env.now_iso,
    };
    match decode_step_json_response(raw) {
        Ok(resp_val) => settle_push_success(
            deps.storage,
            &settle_req,
            &resp_val,
            &meta.sent_meta,
            meta.total_queued,
        ),
        Err(SyncError::HttpStatus(http))
            if http.status == 400
                && http.code.as_deref() == Some("document_sync_content_key_epoch_ahead") =>
        {
            Ok(DocumentPushOutcome::ContentKeyEpochAhead)
        }
        Err(SyncError::HttpStatus(http))
            if http.status == 404 && http.code.as_deref() == Some("document_not_found") =>
        {
            Ok(DocumentPushOutcome::AuthoritativeNotFound)
        }
        Err(SyncError::HttpStatus(http))
            if http.status == 409
                && http.code.as_deref() == Some("document_sync_update_id_conflict") =>
        {
            Ok(DocumentPushOutcome::Conflict(
                DocumentSyncConflictKind::UpdateIdConflict,
            ))
        }
        Err(SyncError::HttpStatus(ref http)) if http.status == 409 => handle_push_conflict(
            deps.storage,
            deps.rng,
            &settle_req,
            &meta.sent_meta,
            meta.total_queued,
            http.code.as_deref(),
            http.body.as_ref(),
        ),
        Err(err) => Err(err),
    }
}

pub(super) struct PushPassContext {
    pub(super) base_frontier: DocumentPullFrontier,
    pub(super) sent_cursor: Option<String>,
    pub(super) queued: Vec<DocumentHistoryUpdate>,
    pub(super) after_409_repair: bool,
}

impl DocumentSyncStepMachine {
    pub(super) fn start_current_dek_push<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        proj: &Value,
        pass: &PushPassContext,
        hydrated_keks: bool,
    ) -> Result<Option<HttpRequest>, SyncError> {
        let (req, meta) = build_current_dek_push_request(
            deps,
            &self.app_kind,
            &self.local_id,
            &self.document_id,
            proj,
            self.budget.rekey_passes,
            &pass.base_frontier,
            pass.sent_cursor.clone(),
            &pass.queued,
            pass.after_409_repair,
            hydrated_keks,
        )?;
        self.phase = DocSyncPhase::AwaitPushResponse(Box::new(meta));
        Ok(Some(req))
    }

    pub(super) fn step_hydrate_push_keks<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        mut state: Box<HydratePushKeksState>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<Option<HttpRequest>, SyncError> {
        match state.sub.step(deps, incoming)? {
            SyncStepProgress::NeedHttp(req) => {
                self.phase = DocSyncPhase::HydratePushKeks(state);
                Ok(Some(req))
            }
            SyncStepProgress::Done(()) => {
                let proj = self.current_projection()?.clone();
                let pass = PushPassContext {
                    base_frontier: state.base_frontier,
                    sent_cursor: state.sent_cursor,
                    queued: state.queued,
                    after_409_repair: state.after_409_repair,
                };
                self.start_current_dek_push(deps, &proj, &pass, true)
            }
        }
    }
}
