//! Pull-page DEK unwrapping, page application, and frontier request builder
//! helpers for [`super::step_doc_pull::DrainPullPagesStep`].

use std::collections::BTreeMap;

use serde_json::{Map, Value};
use tearleads_client::ports::{HttpMethod, HttpRequest};
use zeroize::Zeroizing;

use crate::materializer::DocumentMaterializationInput;

use super::crypto_dek::unwrap_document_dek_from_targets;
use super::document_pull::{ApplyPulledPageInput, judge_and_apply_pulled_document_page};
use super::document_stale_heal_seal::extract_doc_org_id;
use super::document_stale_heal_support::{collect_document_container_keks, req_field};
use super::document_sync_wire::{DocumentPullFrontier, DocumentSyncResponseWire};
use super::executor_authz::build_document_write_authorizations_for_updates;
use super::executor_keys::open_bundle_sealed_dek_keyring;
use super::projections::recover_document_dek_epochs;
use super::projections_logs::RecoveredDocumentDeks;
use super::step_http::{StepPorts, StepRuntimeDeps};
use super::{SyncError, validate_path_segment};

pub(super) const MAX_PULL_PAGES_PER_SYNC: u32 = 64;

pub(super) struct PullPageContext {
    pub(super) base_frontier: DocumentPullFrontier,
    pub(super) sent_cursor: Option<String>,
    pub(super) response: DocumentSyncResponseWire,
    pub(super) is_first_page: bool,
    pub(super) page_count: u32,
}

pub(super) struct DekRecoveryState {
    pub(super) page: PullPageContext,
    pub(super) current_epoch: u32,
    pub(super) current_comm: String,
    pub(super) current_dek: Option<Zeroizing<[u8; 32]>>,
    pub(super) by_epoch: BTreeMap<u32, Zeroizing<[u8; 32]>>,
    pub(super) hydrated_kek_logs: bool,
    pub(super) kek_log_err: Option<SyncError>,
}

pub(super) enum DekRecoveryNeed {
    NeedCurrentKekLogs(Box<DekRecoveryState>),
    NeedHistoricalKekLogs(Box<DekRecoveryState>),
    NeedDekLog(Box<DekRecoveryState>),
    Ready {
        page: Box<PullPageContext>,
        deks: RecoveredDocumentDeks,
    },
}

pub(super) fn begin_dek_recovery<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    document_id: &str,
    doc_projection: &Value,
    page: PullPageContext,
) -> Result<DekRecoveryNeed, SyncError> {
    let collected = collect_document_container_keks(
        deps.crypto,
        doc_projection,
        deps.exec.caller_keys(),
        deps.exec.known_container_keks(),
    )?;
    for (k, v) in collected {
        let _ = deps.exec.known_container_keks_mut().insert(k, v);
    }
    let bundle = doc_projection
        .get("contentKeyBundle")
        .ok_or_else(|| SyncError::Protocol("doc projection missing contentKeyBundle".to_owned()))?;
    let current_epoch = u32::try_from(
        bundle
            .get("contentKeyEpoch")
            .and_then(Value::as_u64)
            .filter(|&e| e >= 1)
            .ok_or_else(|| SyncError::Protocol("bundle missing contentKeyEpoch".to_owned()))?,
    )
    .map_err(|_| SyncError::Protocol("contentKeyEpoch exceeds u32".to_owned()))?;
    let current_comm = req_field(bundle, "contentKeyCommitment", "contentKeyBundle")?.to_owned();
    let current_dek = unwrap_document_dek_from_targets(
        document_id,
        current_epoch,
        &current_comm,
        bundle.get("targets").and_then(Value::as_array),
        deps.exec.known_container_keks(),
    )?;
    let state = DekRecoveryState {
        page,
        current_epoch,
        current_comm,
        current_dek,
        by_epoch: BTreeMap::new(),
        hydrated_kek_logs: false,
        kek_log_err: None,
    };
    if state.current_dek.is_none() {
        return Ok(DekRecoveryNeed::NeedCurrentKekLogs(Box::new(state)));
    }
    finish_inline_dek_check(deps, document_id, doc_projection, state)
}

pub(super) fn continue_dek_after_current_kek_logs<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    document_id: &str,
    doc_projection: &Value,
    mut state: DekRecoveryState,
) -> Result<DekRecoveryNeed, SyncError> {
    let bundle = doc_projection
        .get("contentKeyBundle")
        .ok_or_else(|| SyncError::Protocol("doc projection missing contentKeyBundle".to_owned()))?;
    state.current_dek = unwrap_document_dek_from_targets(
        document_id,
        state.current_epoch,
        &state.current_comm,
        bundle.get("targets").and_then(Value::as_array),
        deps.exec.known_container_keks(),
    )?;
    if state.current_dek.is_none() {
        if let Some(err) = state.kek_log_err {
            return Err(err);
        }
        return Err(SyncError::Crypto(format!(
            "unable to unwrap document {document_id} epoch {} DEK",
            state.current_epoch
        )));
    }
    finish_inline_dek_check(deps, document_id, doc_projection, state)
}

fn finish_inline_dek_check<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    document_id: &str,
    doc_projection: &Value,
    mut state: DekRecoveryState,
) -> Result<DekRecoveryNeed, SyncError> {
    let current_dek = state.current_dek.clone().ok_or_else(|| {
        SyncError::Crypto(format!(
            "unable to unwrap document {document_id} epoch {} DEK",
            state.current_epoch
        ))
    })?;
    let bundle = doc_projection
        .get("contentKeyBundle")
        .ok_or_else(|| SyncError::Protocol("doc projection missing contentKeyBundle".to_owned()))?;
    let _ = state
        .by_epoch
        .insert(state.current_epoch, current_dek.clone());
    open_bundle_sealed_dek_keyring(
        deps.crypto,
        document_id,
        bundle,
        state.current_epoch,
        &state.current_comm,
        &current_dek,
        &mut state.by_epoch,
    )?;
    if state
        .page
        .response
        .updates
        .iter()
        .any(|u| !state.by_epoch.contains_key(&u.access_epoch))
    {
        if !state.hydrated_kek_logs {
            return Ok(DekRecoveryNeed::NeedHistoricalKekLogs(Box::new(state)));
        }
        return Ok(DekRecoveryNeed::NeedDekLog(Box::new(state)));
    }
    Ok(DekRecoveryNeed::Ready {
        page: Box::new(state.page),
        deks: RecoveredDocumentDeks {
            by_epoch: state.by_epoch,
        },
    })
}

pub(super) fn finalize_dek_log_recovery<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    document_id: &str,
    doc_projection: &Value,
    state: DekRecoveryState,
    log_epochs: &[Value],
) -> Result<(PullPageContext, RecoveredDocumentDeks), SyncError> {
    let DekRecoveryState {
        page,
        current_epoch,
        current_comm,
        current_dek,
        kek_log_err,
        ..
    } = state;
    let bundle = doc_projection
        .get("contentKeyBundle")
        .ok_or_else(|| SyncError::Protocol("doc projection missing contentKeyBundle".to_owned()))?;
    let current_dek = current_dek
        .as_ref()
        .ok_or_else(|| SyncError::Crypto("missing current document DEK".to_owned()))?;
    let recovered = recover_document_dek_epochs(
        deps.crypto,
        document_id,
        current_epoch,
        current_dek,
        &current_comm,
        bundle.get("sealedKeyring"),
        log_epochs,
        deps.exec.known_container_keks(),
    )
    .map_err(|dek_err| match kek_log_err {
        Some(kek_err) => SyncError::Crypto(format!(
            "{dek_err} (while container KEK-log hydration also failed: {kek_err})"
        )),
        None => dek_err,
    })?;
    Ok((page, recovered))
}

pub(super) fn apply_pulled_page_and_next_frontier<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    doc_projection: &Value,
    page: PullPageContext,
    recovered_deks: &RecoveredDocumentDeks,
) -> Result<Option<(DocumentPullFrontier, DocumentPullFrontier, u32)>, SyncError> {
    let organization_id = extract_doc_org_id(doc_projection)?;
    let primary_container = doc_projection
        .get("documentManifest")
        .and_then(|m| m.get("state"))
        .and_then(|s| s.get("linkedContainerIds"))
        .and_then(Value::as_array)
        .and_then(|a| a.first())
        .and_then(Value::as_str)
        .map(str::to_owned);
    let doc_peer_id = deps
        .exec
        .peer_id_for_document(deps.storage, app_kind, local_id)?;
    let auths = build_document_write_authorizations_for_updates(
        doc_projection,
        &page.response.content_key_bundles,
        &page.response.updates,
        deps.exec.group_policies(),
    )?;
    let proj_meta = DocumentMaterializationInput {
        local_id,
        document_id: Some(document_id),
        container_id: primary_container.as_deref(),
        organization_id: Some(organization_id.as_str()),
        icon: None,
        updated_at: deps.env.now_iso,
    };
    let applied = judge_and_apply_pulled_document_page(
        deps.storage,
        deps.crypto,
        &page.response,
        &ApplyPulledPageInput {
            app_kind,
            local_id,
            organization_id: &organization_id,
            own_peer_id: doc_peer_id,
            deks: recovered_deks,
            writer_public_keys: deps.exec.signer_public_keys(),
            document_authorizations: &auths,
            is_first_page: page.is_first_page,
            sent_processed_cursor: if page.is_first_page {
                page.sent_cursor.as_deref()
            } else {
                None
            },
            rebuild_budget_bytes: None,
            projection_metadata: Some(&proj_meta),
            now_iso: deps.env.now_iso,
        },
    )?;
    deps.exec.stats_mut().incr_pull_page();
    if !applied.has_more {
        return Ok(None);
    }
    let Some(next_cursor) = page.response.pull_page.next_cursor else {
        return Ok(None);
    };
    let next_page_count = page.page_count.saturating_add(1);
    if next_page_count >= MAX_PULL_PAGES_PER_SYNC {
        return Err(SyncError::Protocol(format!(
            "document pull exceeded {MAX_PULL_PAGES_PER_SYNC} pages for {document_id}"
        )));
    }
    let mut next_frontier = page.base_frontier.clone();
    next_frontier.local_version_vector = Some(applied.frontier_version_vector);
    next_frontier.processed_through_update_id = None;
    next_frontier.pull_cursor = Some(next_cursor);
    Ok(Some((page.base_frontier, next_frontier, next_page_count)))
}

pub(super) fn build_pull_page_request<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    frontier: &DocumentPullFrontier,
) -> Result<HttpRequest, SyncError> {
    validate_path_segment(&frontier.document_id, "documentId")?;
    let mut body = Map::new();
    frontier.write_fields_into(&mut body)?;
    body.insert("outgoingUpdates".to_owned(), Value::Array(Vec::new()));
    let path = format!("/documents/{}/sync", frontier.document_id);
    let body_val = Value::Object(body);
    deps.env
        .build_json_request(HttpMethod::Post, &path, Some(&body_val), true)
}
