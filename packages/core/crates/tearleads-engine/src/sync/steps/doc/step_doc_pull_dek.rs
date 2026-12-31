//! Pull-page DEK unwrapping, page application, and frontier request builder
//! helpers for [`crate::sync::steps::doc::step_doc_pull::DrainPullPagesStep`].

use serde_json::Value;
use tearleads_client::repos::verdicts::get_document_sync_progress;
use zeroize::Zeroizing;

#[path = "step_doc_key_pin.rs"]
pub(in crate::sync) mod key_pin;

use crate::materializer::DocumentMaterializationInput;

pub(in crate::sync) use self::key_pin::ensure_verified_document_placeholder_projection;
use self::key_pin::persist_content_key_bundle_if_current_or_newer;

use crate::sync::SyncError;
use crate::sync::documents::document_loro_isolation::{
    LoroDocScope, OwnedLoroWindowScope, next_pull_page_frontier,
};
use crate::sync::documents::document_pull::{
    ApplyPulledPageInput, PulledPageApplyResult, try_judge_and_apply_pulled_document_page_in_window,
};
use crate::sync::documents::document_stale_heal_seal::extract_doc_org_id;
use crate::sync::documents::document_stale_heal_support::{
    collect_document_container_keks, req_field,
};
use crate::sync::documents::document_sync_wire::{DocumentPullFrontier, DocumentSyncResponseWire};
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::ids::DocumentId;
use crate::sync::keys::crypto_dek::unwrap_document_dek_from_targets;
use crate::sync::proj::projections_logs::RecoveredDocumentDeks;
use crate::sync::projections::{
    DocumentDekRecoveryInput, parse_document_dek_log_epochs, parse_optional_document_dek_keyring,
    recover_document_dek_epochs,
};
use crate::sync::runner::executor_authz::build_document_write_authorizations_for_updates;
use crate::sync::runner::executor_doc_adopt_move::folder_shown_after_read;
use crate::sync::runner::executor_doc_pull::draw_new_row_salt;
use crate::sync::runner::executor_doc_purge::read_bundle_epoch;
use crate::sync::runner::executor_keys::open_bundle_sealed_dek_keyring;
use crate::sync::steps::doc::step_doc_key_trust::verify_older_document_keys;
use crate::sync::steps::doc::step_doc_pull::DrainPullPagesStep;
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps};
use crate::sync::trust::device_keys::EpochSecretMap;
use crate::sync::trust::held_people::HeldPeople;
use crate::sync::trust::vouched_users::VouchedUsers;

pub(in crate::sync) struct PullPageContext {
    pub(in crate::sync) base_frontier: DocumentPullFrontier,
    pub(in crate::sync) sent_cursor: Option<String>,
    pub(in crate::sync) response: DocumentSyncResponseWire,
    pub(in crate::sync) is_first_page: bool,
    pub(in crate::sync) page_count: u32,
    pub(in crate::sync) held: HeldPeople,
    /// Ensures at most one `PeerClaim` author-chain warmup attempt per page so
    /// an unresolvable claim author can never spin `DrainPullPagesStep`.
    pub(in crate::sync) warmed_claim_authors: bool,
}

pub(in crate::sync) struct DekRecoveryState {
    pub(in crate::sync) page: PullPageContext,
    pub(in crate::sync) current_epoch: u32,
    pub(in crate::sync) current_comm: String,
    pub(in crate::sync) current_dek: Option<Zeroizing<[u8; 32]>>,
    pub(in crate::sync) by_epoch: EpochSecretMap,
    pub(in crate::sync) hydrated_kek_logs: bool,
    pub(in crate::sync) kek_log_err: Option<SyncError>,
}

pub(in crate::sync) enum DekRecoveryNeed {
    NeedCurrentKekLogs(Box<DekRecoveryState>),
    NeedHistoricalKekLogs(Box<DekRecoveryState>),
    NeedDekLog(Box<DekRecoveryState>),
    Ready {
        page: Box<PullPageContext>,
        deks: RecoveredDocumentDeks,
    },
}

pub(crate) struct CurrentProjectionDek<'a> {
    pub(crate) bundle: &'a Value,
    pub(crate) epoch: u32,
    pub(crate) commitment: &'a str,
    pub(crate) dek: Option<Zeroizing<[u8; 32]>>,
}

/// Collects container KEKs (when `recollect` is set) and attempts to unwrap
/// the current document DEK from a verified projection's `contentKeyBundle`.
pub(crate) fn unwrap_current_projection_dek<'a, P: StepPorts>(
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

pub(in crate::sync) fn begin_dek_recovery<P: StepPorts>(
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

pub(in crate::sync) fn continue_dek_after_current_kek_logs<P: StepPorts>(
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

pub(in crate::sync) fn finalize_dek_log_recovery<P: StepPorts>(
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
    let keyring = parse_optional_document_dek_keyring(bundle.get("sealedKeyring"));
    let recovered = parse_document_dek_log_epochs(log_epochs)
        .and_then(|parsed_epochs| {
            recover_document_dek_epochs(
                deps.crypto,
                &DocumentDekRecoveryInput {
                    document_id: DocumentId::new(document_id),
                    current_epoch,
                    current_dek,
                    current_commitment: &current_comm,
                    current_keyring: keyring.as_ref(),
                    log_epochs: &parsed_epochs,
                    container_keks_by_epoch_id: deps.exec.known_container_keks(),
                },
            )
        })
        .map_err(|dek_err| match kek_log_err {
            Some(kek_err) => SyncError::Crypto(format!(
                "{dek_err} (while container KEK-log hydration also failed: {kek_err})"
            )),
            None => dek_err,
        })?;
    Ok((page, recovered))
}

pub(in crate::sync) struct PulledDocScope<'a> {
    pub(in crate::sync) app_kind: &'a str,
    pub(in crate::sync) local_id: &'a str,
    pub(in crate::sync) document_id: &'a str,
    pub(in crate::sync) doc_projection: &'a Value,
}

pub(in crate::sync) enum PulledPageStepOutcome {
    Done,
    NextPage(Box<(DocumentPullFrontier, DocumentPullFrontier, u32)>),
    NeedWarmClaimAuthors {
        page: Box<PullPageContext>,
        missing_users: Vec<String>,
    },
}

pub(in crate::sync) fn apply_pulled_page_and_next_frontier<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    doc: &PulledDocScope<'_>,
    page: PullPageContext,
    recovered_deks: &RecoveredDocumentDeks,
    warmed_users: &tearleads_core::canonical::StringSet,
) -> Result<PulledPageStepOutcome, SyncError> {
    let (app_kind, local_id, document_id, doc_projection) = (
        doc.app_kind,
        doc.local_id,
        doc.document_id,
        doc.doc_projection,
    );
    let organization_id = extract_doc_org_id(doc_projection)?;
    let vouched = VouchedUsers::compared_for_document(
        VerifiedDocumentHeadRef::from_verified(doc_projection),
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
    let applied_res = try_judge_and_apply_pulled_document_page_in_window(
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
        window_scope.as_ref().map(OwnedLoroWindowScope::as_ref),
        (!page.warmed_claim_authors).then_some((Some(organization_id.as_str()), warmed_users)),
        Some(deps.exec.verified_transparency_coords()),
    );
    drop(writer_public_keys);
    if window_scope.is_some() {
        deps.exec.end_loro_window();
    }
    let applied = match applied_res? {
        PulledPageApplyResult::Applied(outcome) => outcome,
        PulledPageApplyResult::NeedWarmClaimAuthors(missing_users) => {
            return Ok(PulledPageStepOutcome::NeedWarmClaimAuthors {
                page: Box::new(page),
                missing_users,
            });
        }
    };
    finish_pulled_page_step(deps, doc, page, &vouched, applied)
}

fn finish_pulled_page_step<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    doc: &PulledDocScope<'_>,
    mut page: PullPageContext,
    vouched: &VouchedUsers,
    applied: crate::sync::documents::document_sync_types::AppliedPullPageOutcome,
) -> Result<PulledPageStepOutcome, SyncError> {
    page.held.store_vouched(deps, vouched)?;
    if let Some(bundle) = doc.doc_projection.get("contentKeyBundle")
        && persist_content_key_bundle_if_current_or_newer(
            deps.storage,
            doc.app_kind,
            doc.local_id,
            bundle,
        )?
    {
        deps.exec.remove_verified_doc_projection(doc.document_id);
    }
    deps.exec.stats_mut().incr_pull_page();
    let Some(next_cursor) = applied
        .has_more
        .then_some(page.response.pull_page.next_cursor)
        .flatten()
    else {
        return Ok(PulledPageStepOutcome::Done);
    };
    let next = next_pull_page_frontier(
        deps.storage,
        LoroDocScope::new(doc.app_kind, doc.local_id, DocumentId::new(doc.document_id)),
        page.base_frontier,
        page.page_count,
        applied.frontier_version_vector,
        next_cursor,
    )?;
    Ok(PulledPageStepOutcome::NextPage(Box::new(next)))
}

/// Explicit committed-frontier capture state for [`DrainPullPagesStep`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(in crate::sync) enum CommittedFrontierState {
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
    pub(in crate::sync) fn fetch_committed_frontier(
        app_kind: String,
        local_id: String,
        document_id: String,
        doc_projection: Value,
    ) -> Self {
        let mut step = Self::pull_all(app_kind, local_id, document_id, doc_projection);
        step.committed_frontier = CommittedFrontierState::Requested;
        step
    }

    pub(in crate::sync) fn take_server_committed_vv(&mut self) -> Option<String> {
        match std::mem::take(&mut self.committed_frontier) {
            CommittedFrontierState::Received(vv) => Some(vv),
            CommittedFrontierState::Passive | CommittedFrontierState::Requested => None,
        }
    }

    pub(in crate::sync) fn wants_committed_frontier<P: StepPorts>(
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
