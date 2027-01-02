//! Local SQLite sync-refusal and recovery fixture seeder (`seedSyncRefusalsLocal.ts` parity).

use tearleads_client::ports::{ClockPort, StoragePort};
use tearleads_client::repos::document_runtime::{IntentLinkOperation, replace_intent_link_targets};
use tearleads_client::repos::documents::DocumentSyncFailure;
use tearleads_client::repos::intents::{
    LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus, upsert_local_intent,
};
use tearleads_client::repos::try_in_savepoint;
use tearleads_core::canonical::StringMap;
use tearleads_core::dates::format_epoch_ms_iso;

use super::SeedError;
use super::refusals::{
    BlockedContainerCreateIds, OUTBOUND_DOCUMENT_REFUSALS, REFUSED_DOCUMENT_MOVES,
    RefusalDocumentLocalIds, SeedSyncRefusalsLocalInput, SeedSyncRefusalsLocalResult,
};
use super::refusals_blocked::seed_blocked_folder_creates;
use super::refusals_recovery::{seed_quarantined_document, seed_recovery_fixtures};
use super::refusals_writer::{FixtureWriter, OfflineNoteSpec};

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
    let ts = format_epoch_ms_iso(clock.now_ms());

    try_in_savepoint(storage, "seed_sync_refusals_local", |tx| {
        let writer = &mut FixtureWriter {
            storage: tx,
            key: input.signing_private_key,
            ts: &ts,
        };
        let detached_org = writer.id("detached-former-team-org")?;
        let (foreign_parent, path_too_deep) = seed_blocked_folder_creates(writer, input)?;
        let recovery = seed_recovery_fixtures(
            writer,
            input.target_folder_id,
            input.organization_id,
            &detached_org,
        )?;
        let mut outbound_ids =
            seed_outbound_refusals(writer, &path_too_deep, input.organization_id)?;
        let incoming_quarantined =
            seed_quarantined_document(writer, &path_too_deep, input.organization_id)?;
        let mut move_ids = seed_refused_document_moves(writer, input)?;
        let notice_id = seed_local_sync_notice(writer, input, &path_too_deep)?;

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
            detached_organization_id: detached_org,
            detached_pending_folder_move_id: recovery.pending_move,
            detached_retained_folder_id: recovery.retained_folder,
            document_local_ids: RefusalDocumentLocalIds {
                active_orphan: recovery.active_orphan,
                detached_orphan: recovery.detached_orphan,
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
                remotely_purged: recovery.remotely_purged,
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

fn seed_outbound_refusals<S: StoragePort + ?Sized>(
    writer: &mut FixtureWriter<'_, S>,
    path_too_deep: &str,
    organization_id: &str,
) -> Result<StringMap<String>, SeedError> {
    let mut outbound_ids = StringMap::new();
    for spec in OUTBOUND_DOCUMENT_REFUSALS {
        let local_id = writer.note(&OfflineNoteSpec {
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
                attempted_at: writer.ts.to_owned(),
            },
        })?;
        let _ = outbound_ids.insert(spec.code.to_owned(), local_id);
    }
    Ok(outbound_ids)
}

fn seed_refused_document_moves<S: StoragePort + ?Sized>(
    writer: &mut FixtureWriter<'_, S>,
    input: &SeedSyncRefusalsLocalInput<'_>,
) -> Result<StringMap<String>, SeedError> {
    let mut move_ids = StringMap::new();
    for spec in REFUSED_DOCUMENT_MOVES {
        let remote_doc_id = writer.id(&format!("doc-id/{}", spec.key))?;
        let local_id = writer.note(&OfflineNoteSpec {
            key: spec.key,
            title: spec.title,
            body: spec.body,
            container_id: input.target_folder_id,
            organization_id: input.organization_id,
            remote_document_id: Some(&remote_doc_id),
            keep_queued_update: false,
            sync_failure: DocumentSyncFailure::None,
        })?;
        let target_container_id = writer.id(&format!("move-target/{}", spec.key))?;
        let refused = LocalIntentRecord {
            local_id: Some(local_id.clone()),
            source_container_id: Some(input.target_folder_id.to_owned()),
            replace_linked_containers: true,
            sync_status: LocalIntentSyncStatus::Unavailable,
            ..writer.refused_intent(
                &format!("intent/{}", spec.key),
                (LocalIntentLane::DocumentPlacement, "document.move"),
                &remote_doc_id,
                &target_container_id,
                spec.failure_code,
                spec.last_error,
            )?
        };
        upsert_local_intent(writer.storage, &refused)?;
        replace_intent_link_targets(
            writer.storage,
            &refused.id,
            &refused.id,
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

/// Writes the notice if `input` asks for it, and removes one from an earlier run otherwise.
fn seed_local_sync_notice<S: StoragePort + ?Sized>(
    writer: &mut FixtureWriter<'_, S>,
    input: &SeedSyncRefusalsLocalInput<'_>,
    path_too_deep: &str,
) -> Result<Option<String>, SeedError> {
    let notice_id = writer.id("notice/container-move-reverted")?;
    if !input.include_local_sync_notice {
        writer.exec(
            r#"DELETE FROM "local_sync_notices" WHERE id = ?1"#,
            &[&notice_id],
        )?;
        return Ok(None);
    }
    let created_at = writer.ts;
    writer.exec(
        r#"INSERT OR REPLACE INTO "local_sync_notices"
             (id, kind, organization_id, object_id, refusal_code, message, created_at)
           VALUES (?1, 'container_move_reverted', ?2, ?3, 'path_too_deep', ?4, ?5)"#,
        &[
            &notice_id,
            input.organization_id,
            path_too_deep,
            "Folder move was reverted because nesting exceeded the maximum container path depth.",
            created_at,
        ],
    )?;
    Ok(Some(notice_id))
}
