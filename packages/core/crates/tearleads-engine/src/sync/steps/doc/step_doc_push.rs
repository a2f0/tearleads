//! Outgoing document push preparation, stale-heal DEK sealing, and HTTP push
//! response settlement helpers for [`crate::sync::steps::doc::step_doc::DocumentSyncStepMachine`].

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, mark_queued_history_updates_push_attempted,
};
use zeroize::Zeroizing;

use crate::sync::SyncError;
use crate::sync::documents::document_push::{
    DocumentPushOutcome, DocumentPushRequest, SentUpdateMeta, build_push_body,
    encrypt_outgoing_batch, handle_push_conflict, settle_push_success,
};
use crate::sync::documents::document_stale_heal::{
    ResolvedStaleHealMaterial, StaleHealTarget, finish_stale_heal_with_prior_entries,
};
use crate::sync::documents::document_stale_heal_seal::{
    build_authorizing_path_refs, build_refreshed_frontier, collect_authorizing_manifest_hashes,
    extract_doc_org_id,
};
use crate::sync::documents::document_stale_heal_support::{
    collect_document_container_keks, req_field, verified_link_set_manifest_hash,
};
use crate::sync::documents::document_sync_wire::{
    DocumentPullFrontier, DocumentSyncConflictKind, parse_document_sync_conflict,
    parse_document_sync_response,
};
use crate::sync::folders::folder_key_currency::assert_linked_folder_keys_current;
use crate::sync::folders::folder_key_parse::parse_linked_folder_keys_check;
use crate::sync::ids::{DocumentId, ManifestHash, OrganizationId};
use crate::sync::keys::crypto_dek::unwrap_document_dek_from_targets;
use crate::sync::keys::crypto_dek_seal::DocumentDekKeyringEntryInput;
use crate::sync::mutations::stale_document_folders::StaleDocumentFolders;
use crate::sync::runner::executor_doc_purge::{read_bundle_epoch, record_sync_failure};
use crate::sync::steps::doc::step_doc::{
    DocSyncPhase, DocumentSyncStepMachine, HydratePushKeksState,
};
use crate::sync::steps::doc::step_doc_pull_dek::key_pin::read_bundle_commitment;
use crate::sync::steps::doc::step_doc_pull_dek::unwrap_current_projection_dek;
use crate::sync::steps::step_http::{
    StepPorts, StepRuntimeDeps, SyncStepProgress, decode_step_json_response,
};

/// Explicit state for auditing server content-key epoch rewinds against live
/// server projections while skipping cached projections and deduplicating a
/// rewind pair already recorded in this sync pass.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) enum RewindAuditState {
    /// Current projection is cached or already checked; no live check pending.
    Idle { recorded: Option<(u32, u32)> },
    /// Current projection arrived live from the server and awaits a rewind check.
    PendingLiveAudit { recorded: Option<(u32, u32)> },
}

impl Default for RewindAuditState {
    fn default() -> Self {
        Self::Idle { recorded: None }
    }
}

impl RewindAuditState {
    pub(in crate::sync) fn note_live_projection(&mut self) {
        let recorded = match *self {
            Self::Idle { recorded } | Self::PendingLiveAudit { recorded } => recorded,
        };
        *self = Self::PendingLiveAudit { recorded };
    }

    pub(in crate::sync) fn note_recorded_rewind(&mut self, pinned_epoch: u32, server_epoch: u32) {
        *self = Self::Idle {
            recorded: Some((pinned_epoch, server_epoch)),
        };
    }

    pub(in crate::sync) const fn has_recorded_rewind(&self) -> bool {
        matches!(
            *self,
            Self::Idle { recorded: Some(_) } | Self::PendingLiveAudit { recorded: Some(_) }
        )
    }
}

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) enum AdoptedSeedCheckState {
    #[default]
    Unchecked,
    Checked,
}

#[derive(Default, Debug)]
pub(in crate::sync) struct PushLoopBudget {
    pub(in crate::sync) rekey_passes: u32,
    pub(in crate::sync) stale_retries: u32,
    pub(in crate::sync) epoch_ahead_retried: bool,
    pub(in crate::sync) commitment_refresh_retries: u32,
    pub(in crate::sync) lost_ops_reconcile_attempts: u32,
    pub(in crate::sync) rewind_audit: RewindAuditState,
    pub(in crate::sync) rebase_retries: u32,
    pub(in crate::sync) conflict_retries: u32,
    pub(in crate::sync) write_access_checked: bool,
    pub(in crate::sync) pushed_edit: bool,
    pub(in crate::sync) seed_pull_check: AdoptedSeedCheckState,
    pub(in crate::sync) name_reads: u32,
}

pub(in crate::sync) struct PendingPushMeta {
    pub(in crate::sync) organization_id: String,
    pub(in crate::sync) push_frontier: DocumentPullFrontier,
    pub(in crate::sync) base_projection_epoch: u32,
    pub(in crate::sync) base_projection_commitment: String,
    pub(in crate::sync) sent_cursor: Option<String>,
    pub(in crate::sync) sent_meta: Vec<SentUpdateMeta>,
    pub(in crate::sync) sent_start_vvs: Vec<String>,
    pub(in crate::sync) total_queued: usize,
    pub(in crate::sync) healed: Option<ResolvedStaleHealMaterial>,
    pub(in crate::sync) after_409_repair: bool,
}

pub(in crate::sync) struct StaleHealDekFetchState {
    pub(in crate::sync) base_frontier: DocumentPullFrontier,
    pub(in crate::sync) sent_cursor: Option<String>,
    pub(in crate::sync) queued: Vec<DocumentHistoryUpdate>,
    pub(in crate::sync) after_409_repair: bool,
    pub(in crate::sync) organization_id: String,
    pub(in crate::sync) link_set_manifest_hash: String,
    pub(in crate::sync) expected_target_hash: String,
    pub(in crate::sync) stale_epoch: u32,
    pub(in crate::sync) stale_commitment: String,
    pub(in crate::sync) direct_prior: Option<Zeroizing<[u8; 32]>>,
    pub(in crate::sync) collected_keks: tearleads_core::canonical::StringMap<Zeroizing<[u8; 32]>>,
}

pub(in crate::sync) fn init_stale_heal_state<P: StepPorts>(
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
pub(in crate::sync) fn build_stale_heal_push_request<P: StepPorts>(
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
        &StaleHealTarget {
            document_id: DocumentId::new(document_id),
            organization_id: OrganizationId::new(&state.organization_id),
            link_set_manifest_hash: ManifestHash::new(&state.link_set_manifest_hash),
            expected_target_hash: &state.expected_target_hash,
            stale_epoch: state.stale_epoch,
            stale_commitment: &state.stale_commitment,
            author: deps.exec.author(),
            signed_at: deps.env.now_iso,
        },
        prior_entries,
        &state.collected_keks,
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
    if meta.healed.is_some() {
        deps.exec.remove_verified_doc_projection(document_id);
    }
    Ok((req, meta))
}

#[allow(clippy::too_many_arguments)]
#[inline(never)]
pub(in crate::sync) fn build_current_dek_push_request<P: StepPorts>(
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
    let current = unwrap_current_projection_dek(deps, document_id, proj, recollect)?;
    let dek = current
        .dek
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
        current.epoch,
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
    let linked_check = parse_linked_folder_keys_check(proj)?;
    assert_linked_folder_keys_current(&linked_check, stale)?;
    let base_projection_epoch = read_bundle_epoch(proj)?;
    let base_projection_commitment = proj
        .get("contentKeyBundle")
        .and_then(read_bundle_commitment)
        .unwrap_or("")
        .to_owned();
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
        peer_signer_keys: None,
        rekey_only_pass_count: rekey_passes,
        now_iso: deps.env.now_iso,
    };
    let (outgoing_wires, sent_meta, recovery_republish) =
        encrypt_outgoing_batch(deps.crypto, deps.rng, &push_req, queued)?;
    let body_val = match build_push_body(&push_req, &outgoing_wires, recovery_republish) {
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
    let sent_ids: Vec<String> = sent_meta.iter().map(|m| m.update_id.clone()).collect();
    mark_queued_history_updates_push_attempted(deps.storage, app_kind, local_id, &sent_ids)?;
    let sent_start_vvs: Vec<String> = outgoing_wires
        .iter()
        .map(|w| w.partial_start_version_vector.clone())
        .collect();
    let meta = PendingPushMeta {
        organization_id: doc_org_id,
        push_frontier,
        base_projection_epoch,
        base_projection_commitment,
        sent_cursor,
        sent_meta,
        sent_start_vvs,
        total_queued: queued.len(),
        healed,
        after_409_repair,
    };
    Ok((req, meta))
}

pub(in crate::sync) fn settle_push_http_response<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    app_kind: &str,
    local_id: &str,
    rekey_passes: u32,
    meta: &PendingPushMeta,
    raw: Result<HttpResponse, PortError>,
) -> Result<DocumentPushOutcome, SyncError> {
    let empty_val = Value::Null;
    let author = deps.exec.author();
    let org_signers = deps.exec.signers_for_org(
        (!meta.organization_id.is_empty()).then_some(meta.organization_id.as_str()),
    );
    let settle_req = DocumentPushRequest {
        app_kind,
        local_id,
        organization_id: &meta.organization_id,
        frontier: &meta.push_frontier,
        current_dek: Zeroizing::new([0_u8; 32]),
        authorizing_container_path_refs: &empty_val,
        dependency_manifest_hashes: &[],
        writer_user_id: &author.signer_user_id,
        writer_device_id: &author.signer_device_id,
        writer_public_key: &author.signer_public_key,
        writer_secret_key: Zeroizing::new(Vec::new()),
        peer_signer_keys: Some(org_signers.as_ref()),
        content_key_bundle: None,
        rekey_only_pass_count: rekey_passes,
        now_iso: deps.env.now_iso,
    };
    match decode_step_json_response(raw) {
        Ok(resp_val) => {
            let response = parse_document_sync_response(
                &resp_val,
                &settle_req.frontier.document_id,
                settle_req.frontier.content_key_epoch,
            )?;
            settle_push_success(
                deps.storage,
                &settle_req,
                response,
                &meta.sent_meta,
                meta.total_queued,
                Some(deps.exec.verified_transparency_coords()),
            )
        }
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
        Err(SyncError::HttpStatus(ref http)) if http.status == 409 => {
            let conflict = parse_document_sync_conflict(http.code.as_deref(), http.body.as_ref())?;
            handle_push_conflict(
                deps.storage,
                deps.rng,
                &settle_req,
                &meta.sent_meta,
                meta.total_queued,
                conflict,
            )
        }
        Err(err) => Err(err),
    }
}

pub(in crate::sync) struct PushPassContext {
    pub(in crate::sync) base_frontier: DocumentPullFrontier,
    pub(in crate::sync) sent_cursor: Option<String>,
    pub(in crate::sync) queued: Vec<DocumentHistoryUpdate>,
    pub(in crate::sync) after_409_repair: bool,
}

impl DocumentSyncStepMachine {
    pub(in crate::sync) fn start_current_dek_push<P: StepPorts>(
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

    pub(in crate::sync) fn step_hydrate_push_keks<P: StepPorts>(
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
