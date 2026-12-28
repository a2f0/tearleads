//! Pull-page DEK unwrapping, page application, and frontier request builder
//! helpers for [`super::step_doc_pull::DrainPullPagesStep`].

use serde_json::{Map, Value};
use tearleads_client::ports::{HttpMethod, HttpRequest, StoragePort};
use tearleads_client::repos::verdicts::get_document_sync_progress;
use zeroize::Zeroizing;

#[path = "step_doc_key_pin.rs"]
pub(super) mod key_pin;

use crate::materializer::DocumentMaterializationInput;

use self::key_pin::persist_content_key_bundle_if_current_or_newer;

use super::containers::container_roles::{names_another_document, require_signed_name};
use super::crypto_dek::unwrap_document_dek_from_targets;
use super::device_keys::EpochSecretMap;
use super::document_loro_isolation::read_isolating_page_limit;
use super::document_pull::{ApplyPulledPageInput, judge_and_apply_pulled_document_page_in_window};
use super::document_stale_heal_seal::extract_doc_org_id;
use super::document_stale_heal_support::{collect_document_container_keks, req_field};
use super::document_sync_wire::{DocumentPullFrontier, DocumentSyncResponseWire};
use super::executor_authz::build_document_write_authorizations_for_updates;
use super::executor_doc_adopt_move::folder_shown_after_read;
use super::executor_doc_pull::draw_new_row_salt;
use super::executor_doc_purge::read_bundle_epoch;
use super::executor_keys::open_bundle_sealed_dek_keyring;
use super::held_people::HeldPeople;
use super::projections::recover_document_dek_epochs;
use super::projections_logs::RecoveredDocumentDeks;
use super::step_doc_key_trust::verify_older_document_keys;
use super::step_doc_pull::DrainPullPagesStep;
use super::step_http::{StepPorts, StepRuntimeDeps};
use super::vouched_users::VouchedUsers;
use super::{SyncError, validate_path_segment};

pub(super) const MAX_PULL_PAGES_PER_SYNC: u32 = 64;

pub(super) struct PullPageContext {
    pub(super) base_frontier: DocumentPullFrontier,
    pub(super) sent_cursor: Option<String>,
    pub(super) response: DocumentSyncResponseWire,
    pub(super) is_first_page: bool,
    pub(super) page_count: u32,
    pub(super) held: HeldPeople,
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

pub(super) fn ensure_verified_document_placeholder_projection<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    document_id: &str,
    doc_projection: &Value,
    now_iso: &str,
) -> Result<bool, SyncError> {
    if app_kind == crate::editing::CONTAINER_METADATA_APP_KIND {
        // The folder was corrected, and its own document is asked for next.
        if names_another_document(doc_projection, local_id, document_id) {
            return Ok(false);
        }
        require_signed_name(app_kind, local_id, document_id, doc_projection)?;
        return Ok(true);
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

pub(super) struct CurrentProjectionDek<'a> {
    pub(super) bundle: &'a Value,
    pub(super) epoch: u32,
    pub(super) commitment: &'a str,
    pub(super) dek: Option<Zeroizing<[u8; 32]>>,
}

/// Collects container KEKs (when `recollect` is set) and attempts to unwrap
/// the current document DEK from a verified projection's `contentKeyBundle`.
pub(super) fn unwrap_current_projection_dek<'a, P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    document_id: &str,
    doc_projection: &'a Value,
    recollect: bool,
) -> Result<CurrentProjectionDek<'a>, SyncError> {
    if recollect {
        let collected = collect_document_container_keks(
            deps.crypto,
            doc_projection,
            deps.exec.caller_keys(),
            deps.exec.known_container_keks(),
        )?;
        for (k, v) in collected {
            let _ = deps.exec.known_container_keks_mut().insert(k, v);
        }
    }
    let bundle = doc_projection
        .get("contentKeyBundle")
        .ok_or_else(|| SyncError::protocol("doc projection missing contentKeyBundle"))?;
    let epoch = read_bundle_epoch(doc_projection)?;
    let commitment = req_field(bundle, "contentKeyCommitment", "contentKeyBundle")?;
    let dek = unwrap_document_dek_from_targets(
        document_id,
        epoch,
        commitment,
        bundle.get("targets").and_then(Value::as_array),
        deps.exec.known_container_keks(),
    )?;
    Ok(CurrentProjectionDek {
        bundle,
        epoch,
        commitment,
        dek,
    })
}

pub(super) fn begin_dek_recovery<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    document_id: &str,
    doc_projection: &Value,
    page: PullPageContext,
    extra_held: Option<&HeldPeople>,
) -> Result<DekRecoveryNeed, SyncError> {
    verify_older_document_keys(
        deps,
        doc_projection,
        &page.response.content_key_bundles,
        &page.held,
        extra_held,
    )?;
    let current = unwrap_current_projection_dek(deps, document_id, doc_projection, true)?;
    let state = DekRecoveryState {
        page,
        current_epoch: current.epoch,
        current_comm: current.commitment.to_owned(),
        current_dek: current.dek,
        by_epoch: EpochSecretMap::new(),
        hydrated_kek_logs: false,
        kek_log_err: None,
    };
    if state.current_dek.is_none() {
        return Ok(DekRecoveryNeed::NeedCurrentKekLogs(Box::new(state)));
    }
    finish_inline_dek_check(deps, document_id, current.bundle, state)
}

pub(super) fn continue_dek_after_current_kek_logs<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    document_id: &str,
    doc_projection: &Value,
    mut state: DekRecoveryState,
) -> Result<DekRecoveryNeed, SyncError> {
    let server_bundle = doc_projection
        .get("contentKeyBundle")
        .ok_or_else(|| SyncError::protocol("doc projection missing contentKeyBundle"))?;
    state.current_dek = unwrap_document_dek_from_targets(
        document_id,
        state.current_epoch,
        &state.current_comm,
        server_bundle.get("targets").and_then(Value::as_array),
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
    finish_inline_dek_check(deps, document_id, server_bundle, state)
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

pub(super) struct PulledDocScope<'a> {
    pub(super) app_kind: &'a str,
    pub(super) local_id: &'a str,
    pub(super) document_id: &'a str,
    pub(super) doc_projection: &'a Value,
}

pub(super) fn apply_pulled_page_and_next_frontier<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    doc: &PulledDocScope<'_>,
    mut page: PullPageContext,
    recovered_deks: &RecoveredDocumentDeks,
) -> Result<Option<(DocumentPullFrontier, DocumentPullFrontier, u32)>, SyncError> {
    let (app_kind, local_id, document_id, doc_projection) = (
        doc.app_kind,
        doc.local_id,
        doc.document_id,
        doc.doc_projection,
    );
    let organization_id = extract_doc_org_id(doc_projection)?;
    let vouched = VouchedUsers::compared_for_document(
        doc_projection,
        &organization_id,
        &page.held,
        deps.exec.group_policies(),
    )?;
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
    let window_scope = deps.exec.begin_loro_read_window(deps.env.now_ms);
    let writer_public_keys = page
        .held
        .effective_signers_for_org(deps.exec, Some(&organization_id));
    let applied_res = judge_and_apply_pulled_document_page_in_window(
        deps.storage,
        deps.crypto,
        &page.response,
        &ApplyPulledPageInput {
            app_kind,
            local_id,
            organization_id: &organization_id,
            own_peer_id: doc_peer_id,
            deks: recovered_deks,
            writer_public_keys: &writer_public_keys,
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
        Some(window_scope.as_ref()),
    );
    drop(writer_public_keys);
    deps.exec.end_loro_window();
    let applied = applied_res?;
    page.held.store_vouched(deps, &vouched)?;
    if let Some(bundle) = doc_projection.get("contentKeyBundle")
        && persist_content_key_bundle_if_current_or_newer(deps.storage, app_kind, local_id, bundle)?
    {
        // Evict any stale cached projection so follow-up writes pick up the
        // newly verified epoch or post-restore replacement key.
        deps.exec.remove_verified_doc_projection(document_id);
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
    next_frontier.max_page_updates =
        read_isolating_page_limit(deps.storage, app_kind, local_id, document_id)?;
    next_frontier.processed_through_update_id = None;
    next_frontier.pull_cursor = Some(next_cursor);
    Ok(Some((page.base_frontier, next_frontier, next_page_count)))
}

/// Explicit committed-frontier capture state for [`DrainPullPagesStep`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) enum CommittedFrontierState {
    /// Normal pull; records `pullPage.committedVersionVector` if the server returns it.
    #[default]
    Passive,
    /// Explicitly asks for `includeCommittedFrontier: true` (skipping prefetch/batch caches).
    Requested,
    /// Server returned `pullPage.committedVersionVector` on a page of this pull.
    Received(String),
}

impl DrainPullPagesStep {
    #[must_use]
    pub(super) fn fetch_committed_frontier(
        app_kind: String,
        local_id: String,
        document_id: String,
        doc_projection: Value,
    ) -> Self {
        let mut step = Self::pull_all(app_kind, local_id, document_id, doc_projection);
        step.committed_frontier = CommittedFrontierState::Requested;
        step
    }

    pub(super) fn take_server_committed_vv(&mut self) -> Option<String> {
        match std::mem::take(&mut self.committed_frontier) {
            CommittedFrontierState::Received(vv) => Some(vv),
            CommittedFrontierState::Passive | CommittedFrontierState::Requested => None,
        }
    }

    pub(super) fn wants_committed_frontier<P: StepPorts>(
        &self,
        deps: &mut StepRuntimeDeps<'_, P>,
    ) -> Result<bool, SyncError> {
        if self.verify.is_some() {
            return Ok(false);
        }
        if self.committed_frontier == CommittedFrontierState::Requested {
            return Ok(true);
        }
        Ok(
            get_document_sync_progress(deps.storage, &self.app_kind, &self.local_id)?.is_some_and(
                |prog| prog.document_id == self.document_id && prog.reconcile_lost_ops,
            ),
        )
    }
}

pub(super) fn build_pull_page_request<P: StepPorts>(
    deps: &StepRuntimeDeps<'_, P>,
    frontier: &DocumentPullFrontier,
    include_committed_frontier: bool,
) -> Result<HttpRequest, SyncError> {
    validate_path_segment(&frontier.document_id, "documentId")?;
    let mut body = Map::new();
    frontier.write_fields_into(&mut body)?;
    if include_committed_frontier {
        body.insert("includeCommittedFrontier".to_owned(), Value::Bool(true));
    }
    body.insert("outgoingUpdates".to_owned(), Value::Array(Vec::new()));
    let path = format!("/documents/{}/sync", frontier.document_id);
    let body_val = Value::Object(body);
    deps.env
        .build_json_request(HttpMethod::Post, &path, Some(&body_val), true)
}
