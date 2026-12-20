//! Pull-page DEK unwrapping, page application, and frontier request builder
//! helpers for [`super::step_doc_pull::DrainPullPagesStep`].

use serde_json::{Map, Value};
use tearleads_client::ports::{HttpMethod, HttpRequest, SqlQuery, SqlValue, StoragePort};
use zeroize::Zeroizing;

use crate::materializer::DocumentMaterializationInput;

use super::crypto_dek::unwrap_document_dek_from_targets;
use super::device_keys::EpochSecretMap;
use super::document_pull::{ApplyPulledPageInput, judge_and_apply_pulled_document_page};
use super::document_stale_heal_seal::extract_doc_org_id;
use super::document_stale_heal_support::{collect_document_container_keks, req_field};
use super::document_sync_wire::{DocumentPullFrontier, DocumentSyncResponseWire};
use super::executor_authz::build_document_write_authorizations_for_updates;
use super::executor_doc_adopt_move::folder_shown_after_read;
use super::executor_doc_pull::draw_new_row_salt;
use super::executor_keys::open_bundle_sealed_dek_keyring;
use super::projections::recover_document_dek_epochs;
use super::projections_logs::RecoveredDocumentDeks;
use super::step_doc_key_trust::verify_older_document_keys;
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
    pub(super) by_epoch: EpochSecretMap,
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

fn load_pinned_content_key_bundle<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Option<Value> {
    let res = storage
        .exec(&SqlQuery {
            sql: r#"SELECT content_key_bundle FROM "documents" WHERE app_kind = ?1 AND local_id = ?2"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Text(local_id.to_owned()),
            ],
        })
        .ok()?;
    let SqlValue::Text(raw) = res.rows.first()?.columns.get("content_key_bundle")? else {
        return None;
    };
    serde_json::from_str::<Value>(raw).ok()
}

fn persist_content_key_bundle_if_newer<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    bundle: &Value,
) {
    let Some(new_epoch) = bundle.get("contentKeyEpoch").and_then(Value::as_u64) else {
        return;
    };
    if let Some(existing) = load_pinned_content_key_bundle(storage, app_kind, local_id)
        && existing
            .get("contentKeyEpoch")
            .and_then(Value::as_u64)
            .is_some_and(|e| e >= new_epoch)
    {
        return;
    }
    if let Ok(raw) = serde_json::to_string(bundle) {
        let _ = storage.exec(&SqlQuery {
            sql: r#"UPDATE "documents" SET content_key_bundle = ?3 WHERE app_kind = ?1 AND local_id = ?2"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Text(local_id.to_owned()),
                SqlValue::Text(raw),
            ],
        });
    }
}

fn resolve_effective_pull_bundle<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    server_bundle: &Value,
    current_epoch: u32,
    server_comm: &str,
) -> (Value, String) {
    if let Some(stored) = load_pinned_content_key_bundle(storage, app_kind, local_id)
        && stored.get("contentKeyEpoch").and_then(Value::as_u64) == Some(u64::from(current_epoch))
        && let Some(stored_comm) = stored
            .get("contentKeyCommitment")
            .and_then(Value::as_str)
            .map(str::to_owned)
        && stored_comm != server_comm
    {
        return (stored, stored_comm);
    }
    (server_bundle.clone(), server_comm.to_owned())
}

pub(super) fn ensure_verified_document_placeholder_projection<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    doc_projection: &Value,
    now_iso: &str,
) -> Result<bool, SyncError> {
    if app_kind == crate::editing::CONTAINER_METADATA_APP_KIND {
        if super::containers::container_roles::is_signed_name_of(
            doc_projection,
            local_id,
            document_id,
        ) {
            return Ok(true);
        }
        // The folder was corrected, and its own document is asked for next.
        if super::containers::container_roles::names_another_document(
            doc_projection,
            local_id,
            document_id,
        ) {
            return Ok(false);
        }
        return Err(SyncError::protocol(
            "the folder's signed head names another metadata document",
        ));
    }
    if super::executor_doc_adopt_move::is_superseded_doc_row(
        storage,
        app_kind,
        local_id,
        document_id,
    )? {
        return Ok(false);
    }
    if tearleads_client::repos::documents::get_document_projection(storage, local_id)?.is_some() {
        return Ok(true);
    }
    let container_id = doc_projection
        .pointer("/documentManifest/state/linkedContainerIds")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(Value::as_str)
        .map(str::to_owned)
        .or_else(|| {
            tearleads_client::repos::documents::list_document_container_links(storage, document_id)
                .ok()
                .and_then(|links| links.into_iter().next())
        });
    let organization_id = doc_projection
        .pointer("/documentManifest/state/organizationId")
        .and_then(Value::as_str)
        .map(str::to_owned);
    tearleads_client::repos::documents::upsert_document_projection(
        storage,
        &tearleads_client::repos::documents::DocumentProjectionRecord {
            local_id: local_id.to_owned(),
            document_id: Some(document_id.to_owned()),
            container_id,
            organization_id,
            document_kind: "note".to_owned(),
            icon: None,
            title: String::new(),
            updated_at: now_iso.to_owned(),
        },
        "",
        None,
    )?;
    Ok(true)
}

pub(super) fn begin_dek_recovery<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    doc_projection: &Value,
    page: PullPageContext,
) -> Result<DekRecoveryNeed, SyncError> {
    verify_older_document_keys(deps, doc_projection, &page.response.content_key_bundles)?;
    let collected = collect_document_container_keks(
        deps.crypto,
        doc_projection,
        deps.exec.caller_keys(),
        deps.exec.known_container_keks(),
    )?;
    for (k, v) in collected {
        let _ = deps.exec.known_container_keks_mut().insert(k, v);
    }
    let server_bundle = doc_projection
        .get("contentKeyBundle")
        .ok_or_else(|| SyncError::protocol("doc projection missing contentKeyBundle"))?;
    let current_epoch = u32::try_from(
        server_bundle
            .get("contentKeyEpoch")
            .and_then(Value::as_u64)
            .filter(|&e| e >= 1)
            .ok_or_else(|| SyncError::protocol("bundle missing contentKeyEpoch"))?,
    )
    .map_err(|_| SyncError::protocol("contentKeyEpoch exceeds u32"))?;
    let server_comm = req_field(server_bundle, "contentKeyCommitment", "contentKeyBundle")?;
    let (effective_bundle, current_comm) = resolve_effective_pull_bundle(
        deps.storage,
        app_kind,
        local_id,
        server_bundle,
        current_epoch,
        server_comm,
    );
    let current_dek = unwrap_document_dek_from_targets(
        document_id,
        current_epoch,
        &current_comm,
        effective_bundle.get("targets").and_then(Value::as_array),
        deps.exec.known_container_keks(),
    )?;
    let state = DekRecoveryState {
        page,
        current_epoch,
        current_comm,
        current_dek,
        by_epoch: EpochSecretMap::new(),
        hydrated_kek_logs: false,
        kek_log_err: None,
    };
    if state.current_dek.is_none() {
        return Ok(DekRecoveryNeed::NeedCurrentKekLogs(Box::new(state)));
    }
    finish_inline_dek_check(deps, document_id, &effective_bundle, state)
}

pub(super) fn continue_dek_after_current_kek_logs<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    doc_projection: &Value,
    mut state: DekRecoveryState,
) -> Result<DekRecoveryNeed, SyncError> {
    let server_bundle = doc_projection
        .get("contentKeyBundle")
        .ok_or_else(|| SyncError::protocol("doc projection missing contentKeyBundle"))?;
    let server_comm = req_field(server_bundle, "contentKeyCommitment", "contentKeyBundle")?;
    let (effective_bundle, _) = resolve_effective_pull_bundle(
        deps.storage,
        app_kind,
        local_id,
        server_bundle,
        state.current_epoch,
        server_comm,
    );
    state.current_dek = unwrap_document_dek_from_targets(
        document_id,
        state.current_epoch,
        &state.current_comm,
        effective_bundle.get("targets").and_then(Value::as_array),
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
    finish_inline_dek_check(deps, document_id, &effective_bundle, state)
}

fn finish_inline_dek_check<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    document_id: &str,
    bundle: &Value,
    mut state: DekRecoveryState,
) -> Result<DekRecoveryNeed, SyncError> {
    let current_dek = state.current_dek.clone().ok_or_else(|| {
        SyncError::Crypto(format!(
            "unable to unwrap document {document_id} epoch {} DEK",
            state.current_epoch
        ))
    })?;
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
    );
    if state
        .page
        .response
        .updates
        .iter()
        .any(|u| !state.by_epoch.contains_key(&u.content_key_epoch()))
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
        .ok_or_else(|| SyncError::protocol("doc projection missing contentKeyBundle"))?;
    let current_dek = current_dek
        .as_ref()
        .ok_or_else(|| SyncError::crypto("missing current document DEK"))?;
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
    let signed_folders: Vec<&str> = doc_projection
        .pointer("/documentManifest/state/linkedContainerIds")
        .and_then(Value::as_array)
        .map(|folders| folders.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let shown_folder =
        folder_shown_after_read(deps.storage, local_id, document_id, &signed_folders)?;
    let doc_peer_id = deps
        .exec
        .peer_id_for_document(deps.storage, app_kind, local_id)?;
    let new_row_salt = draw_new_row_salt(deps.storage, deps.rng, app_kind, local_id)?;
    let auths = build_document_write_authorizations_for_updates(
        doc_projection,
        &page.response.content_key_bundles,
        &page.response.updates,
        deps.exec.group_policies(),
    )?;
    let proj_meta = DocumentMaterializationInput {
        local_id,
        document_id: Some(document_id),
        container_id: shown_folder.as_deref(),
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
            new_row_salt: new_row_salt.as_deref(),
            projection_metadata: (app_kind != crate::editing::CONTAINER_METADATA_APP_KIND)
                .then_some(&proj_meta),
            now_iso: deps.env.now_iso,
        },
    )?;
    if !applied.accepted_update_ids.is_empty()
        && let Some(bundle) = doc_projection.get("contentKeyBundle")
    {
        persist_content_key_bundle_if_newer(deps.storage, app_kind, local_id, bundle);
    }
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

pub(super) fn apply_recovery_frontier_override(
    frontier: &mut DocumentPullFrontier,
    sent_cursor: &mut Option<String>,
    recovery_start_vvs: &[String],
) -> Result<(), SyncError> {
    if let Some(ref local_vv) = frontier.local_version_vector {
        let mut all_vvs: Vec<&str> = Vec::with_capacity(1 + recovery_start_vvs.len());
        all_vvs.push(local_vv.as_str());
        for vv in recovery_start_vvs {
            all_vvs.push(vv.as_str());
        }
        let lowered = crate::crdt::minimum_version_vectors(&all_vvs)?;
        frontier.local_version_vector = Some(lowered);
    }
    frontier.processed_through_update_id = None;
    *sent_cursor = None;
    Ok(())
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
