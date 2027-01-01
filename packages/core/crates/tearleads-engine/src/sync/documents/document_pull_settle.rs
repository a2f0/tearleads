//! Remote history tail row construction and content-verified queued-update
//! settlement helpers for [`crate::sync::documents::document_pull`].

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::document_attribution::LocalUncommittedAuthor;
use tearleads_client::repos::document_runtime::record_attachment_slots;
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, touch_or_upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin,
    append_remote_history_updates_idempotent, list_queued_history_updates,
    settle_queued_history_update,
};
use tearleads_client::repos::verdicts::{
    DocumentSyncVerdictInput, PullPageKind, PullPagePosition, get_document_sync_progress,
    record_document_sync_verdicts,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};

use crate::crdt::document_shape::list_document_attachments;
use crate::crdt::{
    decode_base64, encode_base64, encode_version_vector, get_import_blob_metadata,
    merge_version_vectors, satisfies_version_vector, version_vectors_equal,
};
use crate::materializer::materialize_pulled_document_projections;

use crate::sync::SyncError;
use crate::sync::documents::document_attribution::{
    VerifiedSpanUpdateInput, build_verified_incoming_update,
    persist_queued_local_uncommitted_in_tx, record_document_verified_attribution_in_tx,
};
use crate::sync::documents::document_loro_isolation::{
    LoroReadWindowScope, advance_loro_isolation_after_page, close_loro_window,
};
use crate::sync::documents::document_pull::{ApplyPulledPageInput, DOCUMENT_VERDICT_JUDGE};
use crate::sync::documents::document_pull_judge::JudgedPullPage;
use crate::sync::documents::document_sync_types::AppliedPullPageOutcome;
use crate::sync::documents::document_sync_wire::DocumentSyncResponseWire;
use crate::sync::runner::executor_doc_adopt_move::is_superseded_doc_row;
use crate::sync::steps::doc::step_doc_finalize::lost_ops::maybe_mark_reconcile_lost_ops;
use crate::transparency::VerifiedTransparencyCoordsCache;

/// Verified signer identity and timestamp extracted from an authenticated `WriteHeader`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::sync) struct VerifiedWriteHeaderMeta {
    pub(in crate::sync) writer_user_id: String,
    pub(in crate::sync) writer_device_id: String,
    pub(in crate::sync) writer_key_fingerprint: String,
    pub(in crate::sync) signed_at: String,
}

pub(in crate::sync) fn build_remote_tail_rows(
    input: &ApplyPulledPageInput<'_>,
    judged: &JudgedPullPage,
) -> Vec<DocumentHistoryUpdate> {
    judged
        .accepted
        .iter()
        .map(|u| DocumentHistoryUpdate {
            id: format!("remote:{}", u.id),
            app_kind: input.app_kind.to_owned(),
            local_id: input.local_id.to_owned(),
            update_data: encode_base64(&u.plaintext),
            created_at: u.created_at.clone(),
            state: HistoryUpdateState::SettledTail {
                origin: SettledTailOrigin::Remote,
                rekey_count: 0,
            },
        })
        .collect()
}

#[inline(never)]
pub(in crate::sync) fn settle_matching_queued_updates_by_content<S: StoragePort + ?Sized>(
    tx: &mut S,
    input: &ApplyPulledPageInput<'_>,
    judged: &JudgedPullPage,
) -> Result<(), RepoError> {
    if judged.accepted.is_empty() {
        return Ok(());
    }
    let queued = list_queued_history_updates(tx, input.app_kind, input.local_id)?;
    if queued.is_empty() {
        return Ok(());
    }
    for acc in &judged.accepted {
        let matched = queued.iter().find(|row| match &row.state {
            HistoryUpdateState::QueuedLocal { update_id, .. }
            | HistoryUpdateState::Outbox { update_id, .. } => update_id == &acc.id,
            HistoryUpdateState::SettledTail { .. } => false,
        });
        let Some(row) = matched else {
            continue;
        };
        let Ok(local_bytes) = decode_base64(&row.update_data) else {
            continue;
        };
        if local_bytes != acc.plaintext.as_slice() {
            continue;
        }
        let Ok(meta) = get_import_blob_metadata(&local_bytes) else {
            continue;
        };
        let spans_match = version_vectors_equal(
            Some(&meta.partial_start_version_vector),
            Some(&acc.partial_start_vv),
        )
        .unwrap_or(false)
            && version_vectors_equal(
                Some(&meta.partial_end_version_vector),
                Some(&acc.partial_end_vv),
            )
            .unwrap_or(false);
        if spans_match {
            let _ = settle_queued_history_update(tx, input.app_kind, input.local_id, &acc.id)?;
        }
    }
    Ok(())
}

pub(in crate::sync) struct PulledPageSettleContext<'a> {
    pub(in crate::sync) response: &'a DocumentSyncResponseWire,
    pub(in crate::sync) input: &'a ApplyPulledPageInput<'a>,
    pub(in crate::sync) judged: &'a JudgedPullPage,
    pub(in crate::sync) accepted_ids: &'a [String],
    pub(in crate::sync) processed_ids: &'a [String],
    pub(in crate::sync) pull_pos: &'a PullPagePosition,
    pub(in crate::sync) has_incomplete: bool,
    pub(in crate::sync) transparency_coords: Option<&'a VerifiedTransparencyCoordsCache>,
}

pub(in crate::sync) fn settle_pulled_verdicts_and_loro_window<S: StoragePort + ?Sized>(
    tx: &mut S,
    ctx: &PulledPageSettleContext<'_>,
    opened_window: Option<LoroReadWindowScope<'_>>,
) -> Result<(), RepoError> {
    let (response, input, judged) = (ctx.response, ctx.input, ctx.judged);
    let pulled_slots: Vec<String> = list_document_attachments(&judged.scratch)
        .into_iter()
        .map(|slot| slot.slot_id)
        .collect();
    if !pulled_slots.is_empty() {
        let _ = record_attachment_slots(
            tx,
            input.app_kind,
            input.local_id,
            &response.document_id,
            &pulled_slots,
            input.now_iso,
        )?;
    }
    let _ = record_document_sync_verdicts(
        tx,
        &DocumentSyncVerdictInput {
            app_kind: input.app_kind,
            local_id: input.local_id,
            document_id: &response.document_id,
            judge: DOCUMENT_VERDICT_JUDGE,
            now_iso: input.now_iso,
            accepted_update_ids: ctx.accepted_ids,
            voids: &judged.voids,
            preemptions: &judged.preemptions,
            pull_page: Some(ctx.pull_pos),
        },
    )?;
    if !judged.accepted.is_empty() {
        let mut ranges = judged
            .accepted
            .iter()
            .map(|acc| (acc.partial_start_vv.as_str(), acc.partial_end_vv.as_str()));
        let verified_claims = super::peer_claim::resolve_verified_peer_claims_for_ranges(
            &judged.scratch,
            &response.document_id,
            &mut ranges,
            input.writer_public_keys,
        );
        let mut incoming = Vec::with_capacity(judged.accepted.len());
        for acc in &judged.accepted {
            let coords = ctx.transparency_coords.map(|c| {
                c.get_for_update_or_doc_epoch(&acc.id, &response.document_id, acc.content_key_epoch)
            });
            incoming.push(build_verified_incoming_update(&VerifiedSpanUpdateInput {
                update_id: &acc.id,
                partial_start_vv: &acc.partial_start_vv,
                partial_end_vv: &acc.partial_end_vv,
                writer_user_id: &acc.verified_header.writer_user_id,
                writer_device_id: &acc.verified_header.writer_device_id,
                writer_key_fingerprint: &acc.verified_header.writer_key_fingerprint,
                signed_at: &acc.verified_header.signed_at,
                server_created_at: &acc.created_at,
                transparency: coords.as_ref(),
                peer_claims: Some(&verified_claims),
            })?);
        }
        let _ = record_document_verified_attribution_in_tx(
            tx,
            input.app_kind,
            input.local_id,
            &incoming,
        )?;
    }
    persist_queued_local_uncommitted_in_tx(
        tx,
        input.app_kind,
        input.local_id,
        &LocalUncommittedAuthor::default(),
    )?;
    advance_loro_isolation_after_page(
        tx,
        input.app_kind,
        input.local_id,
        &response.document_id,
        ctx.processed_ids,
        !ctx.has_incomplete,
    )?;
    if let Some(scope) = opened_window {
        let _ = close_loro_window(tx, input.app_kind, input.local_id, scope)?;
    }
    Ok(())
}

pub(in crate::sync) fn build_updated_document_row(
    existing: Option<DocumentRecord>,
    response: &DocumentSyncResponseWire,
    input: &ApplyPulledPageInput<'_>,
    final_frontier: &str,
    accepted_end_vvs: &[&str],
    no_deferred: bool,
) -> Result<DocumentRecord, RepoError> {
    let mut doc_row = existing.unwrap_or_else(|| DocumentRecord {
        app_kind: input.app_kind.to_owned(),
        local_id: input.local_id.to_owned(),
        document_id: Some(response.document_id.clone()),
        access_epoch: 1,
        access_state_hash: None,
        effective_access_level: "read".to_owned(),
        last_commit_lsn: None,
        pending_base_version: None,
        pull_continuation: None,
        peer_salt: input.new_row_salt.map(str::to_owned),
        committed_version: None,
        recovery_generation: 0,
        recovery_document_id: None,
        snapshot_end_version: String::new(),
        restored_from_backup: false,
        sync_failure: DocumentSyncFailure::None,
        updated_at: input.now_iso.to_owned(),
    });
    doc_row.document_id = Some(response.document_id.clone());
    if response.commit_lsn_tracked
        && let Some(ref lsn) = response.commit_lsn
    {
        doc_row.last_commit_lsn = Some(lsn.clone());
    }
    doc_row.pull_continuation = if no_deferred {
        response.pull_page.next_cursor.clone()
    } else {
        None
    };
    doc_row.snapshot_end_version = if doc_row.snapshot_end_version.is_empty() {
        final_frontier.to_owned()
    } else if doc_row.snapshot_end_version == final_frontier
        || satisfies_version_vector(Some(doc_row.snapshot_end_version.as_str()), final_frontier)
            .unwrap_or(false)
    {
        doc_row.snapshot_end_version
    } else {
        merge_version_vectors(&[doc_row.snapshot_end_version.as_str(), final_frontier]).map_err(
            |err| RepoError::corrupt_row("documents", "snapshot_end_version", err.to_string()),
        )?
    };
    // Raise `committed_version` strictly from accepted remote update spans,
    // NEVER from `final_frontier` (which includes unsent local queued ops).
    raise_committed_version(&mut doc_row, accepted_end_vvs)?;
    input.now_iso.clone_into(&mut doc_row.updated_at);
    Ok(doc_row)
}

/// Adds `end_vvs`, which the server has accepted, to what `doc_row` knows is on the server.
pub(in crate::sync) fn raise_committed_version(
    doc_row: &mut DocumentRecord,
    end_vvs: &[&str],
) -> Result<(), RepoError> {
    if end_vvs.is_empty() {
        return Ok(());
    }
    let mut all_vvs = Vec::with_capacity(end_vvs.len() + 1);
    all_vvs.extend(doc_row.committed_version.as_deref());
    all_vvs.extend_from_slice(end_vvs);
    let merged = merge_version_vectors(&all_vvs)
        .map_err(|err| RepoError::corrupt_row("documents", "committed_version", err.to_string()))?;
    doc_row.committed_version = Some(merged);
    Ok(())
}

pub(in crate::sync) fn build_pull_page_position(
    response: &DocumentSyncResponseWire,
    input: &ApplyPulledPageInput<'_>,
    has_deferred: bool,
) -> PullPagePosition {
    let p = &response.pull_page;
    let kind = match (has_deferred, input.is_first_page, p.has_more) {
        (true, _, _) => PullPageKind::Held,
        (false, true, false) => PullPageKind::Single,
        (false, true, true) => PullPageKind::First,
        (false, false, false) => PullPageKind::Last,
        (false, false, true) => PullPageKind::Middle,
    };
    PullPagePosition {
        kind,
        sent_cursor: input.sent_processed_cursor.map(str::to_owned),
        through_update_count: p.through_update_count,
        through_update_id: p.through_update_id.clone(),
    }
}

pub(in crate::sync) fn collect_unwarmed_claim_authors(
    judged: &JudgedPullPage,
    document_id: &str,
    writer_public_keys: &crate::sync::WriterKeyMap,
    org_id: Option<&str>,
    warmed: &tearleads_core::canonical::StringSet,
) -> Vec<String> {
    if judged.accepted.is_empty() {
        return Vec::new();
    }
    let mut ranges = judged
        .accepted
        .iter()
        .map(|u| (u.partial_start_vv.as_str(), u.partial_end_vv.as_str()));
    super::peer_claim::collect_missing_peer_claim_authors_for_ranges(
        &judged.scratch,
        document_id,
        &mut ranges,
        writer_public_keys,
    )
    .into_iter()
    .filter(|uid| !warmed.contains(&crate::sync::runner::executor::scoped_user_key(org_id, uid)))
    .collect()
}

pub(in crate::sync) fn commit_pulled_page_to_storage<S: StoragePort + ?Sized>(
    storage: &mut S,
    response: &DocumentSyncResponseWire,
    input: &ApplyPulledPageInput<'_>,
    judged: &JudgedPullPage,
    opened_window: Option<LoroReadWindowScope<'_>>,
    transparency_coords: Option<&VerifiedTransparencyCoordsCache>,
) -> Result<AppliedPullPageOutcome, SyncError> {
    let final_frontier = encode_version_vector(&judged.scratch);
    let accepted_ids: Vec<_> = judged.accepted.iter().map(|u| u.id.clone()).collect();
    let end_vvs: Vec<_> = judged
        .accepted
        .iter()
        .map(|u| u.partial_end_vv.as_str())
        .collect();
    let voided_ids: Vec<_> = judged.voids.iter().map(|v| v.update_id.clone()).collect();
    let processed_ids: Vec<_> = accepted_ids.iter().chain(&voided_ids).cloned().collect();
    let preempted: Vec<_> = judged
        .preemptions
        .iter()
        .map(|p| p.update_id.clone())
        .collect();
    let has_incomplete = response.pull_page.has_more || !judged.deferred_ids.is_empty();
    let tail_rows = build_remote_tail_rows(input, judged);
    let pull_pos = build_pull_page_position(response, input, !judged.deferred_ids.is_empty());

    let committed = run_in_savepoint(storage, "apply_pulled_page", |tx| {
        let existing = get_document(tx, input.app_kind, input.local_id)?;
        if existing.is_none()
            && is_superseded_doc_row(tx, input.app_kind, input.local_id, &response.document_id)?
        {
            if let Some(scope) = opened_window {
                let _ = close_loro_window(tx, input.app_kind, input.local_id, scope)?;
            }
            return Ok(false);
        }
        if let Some(bound_id) = existing.as_ref().and_then(|d| d.document_id.as_deref())
            && bound_id != response.document_id
        {
            return Err(RepoError::InvalidInput(format!(
                "refusing pull response for document {} against local row bound to {bound_id}",
                response.document_id
            )));
        }
        let prev_progress = get_document_sync_progress(tx, input.app_kind, input.local_id)?;
        let restored = existing.as_ref().is_some_and(|d| d.restored_from_backup);
        append_remote_history_updates_idempotent(tx, &tail_rows)?;
        settle_matching_queued_updates_by_content(tx, input, judged)?;
        let doc_row = build_updated_document_row(
            existing,
            response,
            input,
            &final_frontier,
            &end_vvs,
            judged.deferred_ids.is_empty(),
        )?;
        let _ = touch_or_upsert_document(tx, &doc_row)?;
        settle_pulled_verdicts_and_loro_window(
            tx,
            &PulledPageSettleContext {
                response,
                input,
                judged,
                accepted_ids: &accepted_ids,
                processed_ids: &processed_ids,
                pull_pos: &pull_pos,
                has_incomplete,
                transparency_coords,
            },
            opened_window,
        )?;
        maybe_mark_reconcile_lost_ops(
            tx,
            input,
            response,
            prev_progress.as_ref(),
            restored,
            judged.deferred_ids.is_empty(),
        )?;
        if let Some(proj_meta) = input.projection_metadata {
            let _ = materialize_pulled_document_projections(tx, &judged.scratch, proj_meta)?;
        }
        Ok(true)
    })?;
    if !committed {
        return Ok(AppliedPullPageOutcome::default());
    }

    Ok(AppliedPullPageOutcome {
        accepted_update_ids: accepted_ids,
        voided_update_ids: voided_ids,
        deferred_update_ids: judged.deferred_ids.clone(),
        preempted_update_ids: preempted,
        frontier_version_vector: final_frontier,
        has_more: has_incomplete,
    })
}
