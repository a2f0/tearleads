//! Local SQLite sync-refusal and recovery fixture seeder (`seedSyncRefusalsLocal.ts` parity).

use tearleads_client::ports::{ClockPort, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::document_runtime::{IntentLinkOperation, replace_intent_link_targets};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, replace_document_container_links, upsert_document,
};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange,
    append_history_updates, get_history_checkpoint, save_history_checkpoint_cas,
};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus, upsert_local_intent,
};
use tearleads_client::repos::{RepoError, run_in_savepoint};

use crate::crdt::document_shape::set_document_text;
use crate::crdt::{
    create_document, empty_version_vector, encode_base64, encode_version_vector,
    export_all_updates, export_full_history_snapshot,
};
use crate::materializer::{DocumentMaterializationInput, materialize_document_projections};

use super::SeedError;
use super::calendar_resolve::format_utc_iso_timestamp;
use super::deterministic::{SYNC_REFUSALS_NAMESPACE, derive_seed_local_id, derive_seed_uuid};
use super::refusals::{
    BlockedContainerCreateIds, OUTBOUND_DOCUMENT_REFUSALS, REFUSED_DOCUMENT_MOVES,
    RefusalDocumentLocalIds, SeedSyncRefusalsLocalInput, SeedSyncRefusalsLocalResult,
};
use super::refusals_recovery::{
    seed_blocked_folder_creates, seed_quarantined_document, seed_recovery_fixtures,
};

const BLOCKED_CONTAINER_CREATE_FIXTURES: usize = 2;
const RECOVERY_FIXTURES: usize = 5;
const QUARANTINED_DOCUMENT_FIXTURES: usize = 1;

/// Populates all 16 deterministic local SQLite sync-refusal and recovery
/// fixtures (+1 optional device-local `local_sync_notices` row), structured to
/// stay inert during online sync passes, matching `seedSyncRefusalsLocalState`
/// in `seedSyncRefusalsLocal.ts`. Re-running refreshes deterministic fixture
/// timestamps and snapshots in place with stable derived IDs.
///
/// # Errors
/// Returns [`SeedError`] on key derivation, CRDT, or SQLite failure.
pub fn seed_sync_refusals_local<S, K>(
    storage: &mut S,
    clock: &K,
    input: &SeedSyncRefusalsLocalInput<'_>,
) -> Result<SeedSyncRefusalsLocalResult, SeedError>
where
    S: StoragePort + ?Sized,
    K: ClockPort + ?Sized,
{
    let ts = format_utc_iso_timestamp(clock.now_ms());
    let key = input.signing_private_key;
    let detached_org = derive_seed_uuid(key, SYNC_REFUSALS_NAMESPACE, "detached-former-team-org")?;

    run_seed_in_savepoint(storage, "seed_sync_refusals_local", |tx| {
        let (foreign_parent, path_too_deep) = seed_blocked_folder_creates(tx, input, &ts)?;
        let (active_orphan, detached_orphan, retained_folder, pending_move, remotely_purged) =
            seed_recovery_fixtures(tx, input, &detached_org, &ts)?;

        let mut outbound_ids =
            seed_outbound_refusals(tx, &path_too_deep, input.organization_id, key, &ts)?;
        let incoming_quarantined =
            seed_quarantined_document(tx, &path_too_deep, input.organization_id, key, &ts)?;
        let mut move_ids = seed_refused_document_moves(tx, input, key, &ts)?;

        let notice_id = if input.include_local_sync_notice {
            Some(seed_local_sync_notice(
                tx,
                input.organization_id,
                &path_too_deep,
                key,
                &ts,
            )?)
        } else {
            let stale_nid = derive_seed_uuid(
                key,
                SYNC_REFUSALS_NAMESPACE,
                "notice/container-move-reverted",
            )?;
            exec_raw(
                tx,
                r#"DELETE FROM "local_sync_notices" WHERE id = ?1"#,
                vec![SqlValue::Text(stale_nid)],
            )?;
            None
        };

        let fixture_count = BLOCKED_CONTAINER_CREATE_FIXTURES
            + RECOVERY_FIXTURES
            + OUTBOUND_DOCUMENT_REFUSALS.len()
            + QUARANTINED_DOCUMENT_FIXTURES
            + REFUSED_DOCUMENT_MOVES.len()
            + usize::from(notice_id.is_some());

        Ok(SeedSyncRefusalsLocalResult {
            blocked_container_create_ids: BlockedContainerCreateIds {
                foreign_parent,
                path_too_deep,
            },
            detached_organization_id: detached_org.clone(),
            detached_pending_folder_move_id: pending_move,
            detached_retained_folder_id: retained_folder,
            document_local_ids: RefusalDocumentLocalIds {
                active_orphan,
                detached_orphan,
                incoming_quarantined,
                move_access_denied: move_ids.remove("move_access_denied").unwrap_or_default(),
                move_destination_deleted: move_ids
                    .remove("destination_deleted")
                    .unwrap_or_default(),
                move_partially_applied: move_ids
                    .remove("move_partially_applied")
                    .unwrap_or_default(),
                rekey_exhausted: outbound_ids
                    .remove("rekey_attempts_exhausted")
                    .unwrap_or_default(),
                remotely_purged,
                request_too_large: outbound_ids.remove("request_too_large").unwrap_or_default(),
                two_factor_required: outbound_ids
                    .remove("two_factor_required")
                    .unwrap_or_default(),
                write_access_denied: outbound_ids
                    .remove("write_access_denied")
                    .unwrap_or_default(),
            },
            fixture_count,
            notice_id,
        })
    })
}

pub(super) fn run_seed_in_savepoint<S, T, F>(
    storage: &mut S,
    savepoint_name: &str,
    operation: F,
) -> Result<T, SeedError>
where
    S: StoragePort + ?Sized,
    F: FnOnce(&mut S) -> Result<T, SeedError>,
{
    let mut deferred_err: Option<SeedError> = None;
    match run_in_savepoint(storage, savepoint_name, |tx| match operation(tx) {
        Ok(val) => Ok(val),
        Err(SeedError::Repo(repo_err)) => Err(repo_err),
        Err(other) => {
            deferred_err = Some(other);
            Err(RepoError::InvalidInput("seed savepoint aborted".to_owned()))
        }
    }) {
        Ok(val) => Ok(val),
        Err(repo_err) => Err(deferred_err.unwrap_or(SeedError::Repo(repo_err))),
    }
}

fn seed_outbound_refusals<S: StoragePort + ?Sized>(
    storage: &mut S,
    path_too_deep: &str,
    organization_id: &str,
    key: &[u8],
    ts: &str,
) -> Result<tearleads_core::canonical::StringMap<String>, SeedError> {
    let mut outbound_ids = tearleads_core::canonical::StringMap::new();
    for spec in OUTBOUND_DOCUMENT_REFUSALS {
        let local_id = create_offline_loro_note(
            storage,
            &OfflineNoteSpec {
                key: spec.key,
                title: spec.title,
                body: spec.body,
                container_id: path_too_deep,
                organization_id,
                remote_document_id: None,
                keep_queued_update: true,
                sync_failure: DocumentSyncFailure::Failed {
                    code: Some(spec.code.to_owned()),
                    message: spec.message.to_owned(),
                    attempted_at: ts.to_owned(),
                },
            },
            key,
            ts,
        )?;
        let _ = outbound_ids.insert(spec.code.to_owned(), local_id);
    }
    Ok(outbound_ids)
}

fn seed_refused_document_moves<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &SeedSyncRefusalsLocalInput<'_>,
    key: &[u8],
    ts: &str,
) -> Result<tearleads_core::canonical::StringMap<String>, SeedError> {
    let mut move_ids = tearleads_core::canonical::StringMap::new();
    for spec in REFUSED_DOCUMENT_MOVES {
        let remote_doc_id = derive_seed_uuid(
            key,
            SYNC_REFUSALS_NAMESPACE,
            &format!("doc-id/{}", spec.key),
        )?;
        let local_id = create_offline_loro_note(
            storage,
            &OfflineNoteSpec {
                key: spec.key,
                title: spec.title,
                body: spec.body,
                container_id: input.target_folder_id,
                organization_id: input.organization_id,
                remote_document_id: Some(&remote_doc_id),
                keep_queued_update: false,
                sync_failure: DocumentSyncFailure::None,
            },
            key,
            ts,
        )?;
        let intent_id = derive_seed_uuid(
            key,
            SYNC_REFUSALS_NAMESPACE,
            &format!("intent/{}", spec.key),
        )?;
        let target_container_id = derive_seed_uuid(
            key,
            SYNC_REFUSALS_NAMESPACE,
            &format!("move-target/{}", spec.key),
        )?;
        upsert_local_intent(
            storage,
            &LocalIntentRecord {
                id: intent_id.clone(),
                lane: LocalIntentLane::DocumentPlacement,
                intent_type: "document.move".to_owned(),
                subject_id: remote_doc_id,
                local_id: Some(local_id.clone()),
                target_container_id: target_container_id.clone(),
                source_container_id: Some(input.target_folder_id.to_owned()),
                replace_linked_containers: true,
                remote_container_id: None,
                remote_metadata_document_id: None,
                remote_metadata_access_state_hash: None,
                sync_status: LocalIntentSyncStatus::Unavailable,
                hold: LocalIntentHold::None,
                failure_code: Some(spec.failure_code.to_owned()),
                last_error: Some(spec.last_error.to_owned()),
                last_attempted_at: Some(ts.to_owned()),
                created_at: ts.to_owned(),
                updated_at: ts.to_owned(),
            },
        )?;
        replace_intent_link_targets(
            storage,
            &intent_id,
            &intent_id,
            &[
                (IntentLinkOperation::Link, target_container_id),
                (
                    IntentLinkOperation::Unlink,
                    input.target_folder_id.to_owned(),
                ),
            ],
        )?;
        let _ = move_ids.insert(spec.failure_code.to_owned(), local_id);
    }
    Ok(move_ids)
}

fn seed_local_sync_notice<S: StoragePort + ?Sized>(
    storage: &mut S,
    organization_id: &str,
    path_too_deep: &str,
    key: &[u8],
    ts: &str,
) -> Result<String, SeedError> {
    let nid = derive_seed_uuid(
        key,
        SYNC_REFUSALS_NAMESPACE,
        "notice/container-move-reverted",
    )?;
    exec_raw(
        storage,
        r#"INSERT OR REPLACE INTO "local_sync_notices"
             (id, kind, organization_id, object_id, refusal_code, message, created_at)
           VALUES (?1, 'container_move_reverted', ?2, ?3, 'path_too_deep', ?4, ?5)"#,
        vec![
            SqlValue::Text(nid.clone()),
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Text(path_too_deep.to_owned()),
            SqlValue::Text(
                "Folder move was reverted because nesting exceeded the maximum container path depth."
                    .to_owned(),
            ),
            SqlValue::Text(ts.to_owned()),
        ],
    )?;
    Ok(nid)
}

pub(super) struct OfflineNoteSpec<'a> {
    pub(super) key: &'a str,
    pub(super) title: &'a str,
    pub(super) body: &'a str,
    pub(super) container_id: &'a str,
    pub(super) organization_id: &'a str,
    pub(super) remote_document_id: Option<&'a str>,
    pub(super) keep_queued_update: bool,
    pub(super) sync_failure: DocumentSyncFailure,
}

pub(super) fn create_offline_loro_note<S: StoragePort + ?Sized>(
    storage: &mut S,
    spec: &OfflineNoteSpec<'_>,
    signing_private_key: &[u8],
    ts: &str,
) -> Result<String, SeedError> {
    let local_id = derive_seed_local_id(
        signing_private_key,
        SYNC_REFUSALS_NAMESPACE,
        &format!("local-doc/{}", spec.key),
    )?;
    let doc = create_document(format!("refusal:{local_id}").as_bytes())?;
    set_document_text(&doc, &format!("{}\n\n{}", spec.title, spec.body))?;
    let snapshot = export_full_history_snapshot(&doc)?;
    let updates = export_all_updates(&doc)?;
    let end_vv = encode_version_vector(&doc);
    let empty_vv = empty_version_vector();

    upsert_document(
        storage,
        &DocumentRecord {
            app_kind: "documents".to_owned(),
            local_id: local_id.clone(),
            document_id: spec.remote_document_id.map(str::to_owned),
            access_epoch: 1,
            access_state_hash: None,
            effective_access_level: "admin".to_owned(),
            last_commit_lsn: None,
            pending_base_version: if spec.keep_queued_update {
                Some(empty_vv.clone())
            } else {
                Some(end_vv.clone())
            },
            pull_continuation: None,
            peer_salt: None,
            committed_version: None,
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: end_vv.clone(),
            restored_from_backup: false,
            sync_failure: spec.sync_failure.clone(),
            updated_at: ts.to_owned(),
        },
    )?;

    save_checkpoint_or_conflict(
        storage,
        &DocumentHistoryCheckpoint {
            app_kind: "documents".to_owned(),
            local_id: local_id.clone(),
            snapshot: encode_base64(&snapshot),
            end_version_vector: end_vv.clone(),
            revision: format!("refusal-{}", spec.key),
            updated_at: ts.to_owned(),
        },
    )?;

    // Reset any prior history updates for idempotency on re-run.
    exec_raw(
        storage,
        r#"DELETE FROM "document_history_updates" WHERE app_kind = 'documents' AND local_id = ?1"#,
        vec![SqlValue::Text(local_id.clone())],
    )?;
    if let Some(doc_id) = spec.remote_document_id {
        replace_document_container_links(storage, doc_id, &[spec.container_id], ts)?;
    }
    let _ = materialize_document_projections(
        storage,
        &doc,
        &DocumentMaterializationInput {
            local_id: &local_id,
            document_id: spec.remote_document_id,
            container_id: Some(spec.container_id),
            organization_id: Some(spec.organization_id),
            icon: None,
            updated_at: ts,
        },
    )?;

    if spec.keep_queued_update {
        let update_id = derive_seed_uuid(
            signing_private_key,
            SYNC_REFUSALS_NAMESPACE,
            &format!("queued-update/{}", spec.key),
        )?;
        append_history_updates(
            storage,
            &[DocumentHistoryUpdate {
                id: derive_seed_uuid(
                    signing_private_key,
                    SYNC_REFUSALS_NAMESPACE,
                    &format!("queued-row/{}", spec.key),
                )?,
                app_kind: "documents".to_owned(),
                local_id: local_id.clone(),
                update_data: encode_base64(&updates),
                created_at: ts.to_owned(),
                state: HistoryUpdateState::QueuedLocal {
                    update_id,
                    partial: Some(PartialVersionRange {
                        start_version_vector: empty_vv,
                        end_version_vector: end_vv,
                    }),
                    rekey_count: 0,
                },
            }],
        )?;
    }
    Ok(local_id)
}

pub(super) fn unlink_to_orphan<S: StoragePort + ?Sized>(
    storage: &mut S,
    local_id: &str,
    document_id: Option<&str>,
    organization_id: &str,
) -> Result<(), SeedError> {
    exec_raw(
        storage,
        r#"UPDATE "document_projection" SET container_id = NULL, organization_id = ?1 WHERE local_id = ?2"#,
        vec![
            SqlValue::Text(organization_id.to_owned()),
            SqlValue::Text(local_id.to_owned()),
        ],
    )?;
    if let Some(doc_id) = document_id {
        exec_raw(
            storage,
            r#"DELETE FROM "document_container_projection" WHERE document_id = ?1"#,
            vec![SqlValue::Text(doc_id.to_owned())],
        )?;
    }
    Ok(())
}

pub(super) fn save_checkpoint_or_conflict<S: StoragePort + ?Sized>(
    storage: &mut S,
    checkpoint: &DocumentHistoryCheckpoint,
) -> Result<(), SeedError> {
    let existing_rev = get_history_checkpoint(storage, &checkpoint.app_kind, &checkpoint.local_id)?
        .map(|c| c.revision);
    let saved = save_history_checkpoint_cas(storage, checkpoint, existing_rev.as_deref())?;
    if !saved {
        return Err(SeedError::Repo(RepoError::Conflict(format!(
            "history checkpoint CAS conflict for {}/{}",
            checkpoint.app_kind, checkpoint.local_id
        ))));
    }
    Ok(())
}

pub(super) fn exec_raw<S: StoragePort + ?Sized>(
    storage: &mut S,
    sql: &str,
    bindings: Vec<SqlValue>,
) -> Result<(), SeedError> {
    let _ = storage
        .exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings,
        })
        .map_err(tearleads_client::repos::RepoError::from)?;
    Ok(())
}
