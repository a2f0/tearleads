//! Remote history tail row construction and content-verified queued-update
//! settlement helpers for [`super::document_pull`].

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::RepoError;
use tearleads_client::repos::document_runtime::record_attachment_slots;
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin, list_queued_history_updates,
    settle_queued_history_update,
};
use tearleads_client::repos::verdicts::{
    DocumentSyncVerdictInput, PullPagePosition, record_document_sync_verdicts,
};

use crate::crdt::document_shape::list_document_attachments;
use crate::crdt::{decode_base64, encode_base64, get_import_blob_metadata, version_vectors_equal};

use super::document_loro_isolation::{
    LoroReadWindowScope, advance_loro_isolation_after_page, close_loro_window,
};
use super::document_pull::{ApplyPulledPageInput, DOCUMENT_VERDICT_JUDGE};
use super::document_pull_judge::JudgedPullPage;
use super::document_sync_wire::DocumentSyncResponseWire;

pub(super) fn build_remote_tail_rows(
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
pub(super) fn settle_matching_queued_updates_by_content<S: StoragePort + ?Sized>(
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

#[allow(clippy::too_many_arguments)]
pub(super) fn settle_pulled_verdicts_and_loro_window<S: StoragePort + ?Sized>(
    tx: &mut S,
    response: &DocumentSyncResponseWire,
    input: &ApplyPulledPageInput<'_>,
    judged: &JudgedPullPage,
    accepted_ids: &[String],
    processed_ids: &[String],
    pull_pos: &PullPagePosition,
    has_incomplete: bool,
    opened_window: Option<LoroReadWindowScope<'_>>,
) -> Result<(), RepoError> {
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
            accepted_update_ids: accepted_ids,
            voids: &judged.voids,
            preemptions: &judged.preemptions,
            pull_page: Some(pull_pos),
        },
    )?;
    advance_loro_isolation_after_page(
        tx,
        input.app_kind,
        input.local_id,
        &response.document_id,
        processed_ids,
        !has_incomplete,
    )?;
    if let Some(scope) = opened_window {
        let _ = close_loro_window(tx, input.app_kind, input.local_id, scope)?;
    }
    Ok(())
}
