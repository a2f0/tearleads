//! Blocked folder-create, Recovery (orphans, dormant folder, detached move,
//! `remotely_purged`), and quarantined-verdict local sync-refusal fixtures.

use tearleads_client::ports::{SqlValue, StoragePort};
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::documents::DocumentSyncFailure;
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange,
    append_history_updates,
};
use tearleads_client::repos::intents::{
    LocalIntentHold, LocalIntentLane, LocalIntentRecord, LocalIntentSyncStatus, upsert_local_intent,
};

use crate::crdt::{
    EngineCrdtError, create_document, encode_base64, encode_version_vector, export_all_updates,
    export_full_history_snapshot, get_import_blob_metadata,
};

use super::SeedError;
use super::deterministic::{SYNC_REFUSALS_NAMESPACE, derive_seed_uuid};
use super::refusals::SeedSyncRefusalsLocalInput;
pub(super) use super::refusals_blocked::seed_blocked_folder_creates;
use super::refusals_local::{
    OfflineNoteSpec, create_offline_loro_note, exec_raw, save_checkpoint_or_conflict,
    unlink_to_orphan,
};

pub(super) fn seed_recovery_fixtures<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &SeedSyncRefusalsLocalInput<'_>,
    detached_org: &str,
    ts: &str,
) -> Result<(String, String, String, String, String), SeedError> {
    let (active_orphan, detached_orphan) = seed_orphan_pair(storage, input, detached_org, ts)?;
    let retained_folder_id =
        seed_retained_folder(storage, input.signing_private_key, detached_org, ts)?;
    let pending_move_id =
        seed_detached_pending_move(storage, input.signing_private_key, detached_org, ts)?;
    let remotely_purged = seed_remotely_purged_fixture(storage, input, detached_org, ts)?;
    Ok((
        active_orphan,
        detached_orphan,
        retained_folder_id,
        pending_move_id,
        remotely_purged,
    ))
}

fn seed_orphan_pair<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &SeedSyncRefusalsLocalInput<'_>,
    detached_org: &str,
    ts: &str,
) -> Result<(String, String), SeedError> {
    let key = input.signing_private_key;
    let active_orphan_doc_id =
        derive_seed_uuid(key, SYNC_REFUSALS_NAMESPACE, "doc-id/active-orphan")?;
    let active_orphan = create_offline_loro_note(
        storage,
        &OfflineNoteSpec {
            key: "active-orphan",
            title: "Orphaned Note (Active Org)",
            body: "Orphaned local copy inside your personal organization. Use Save a copy to... or Discard from Recovery.",
            container_id: input.target_folder_id,
            organization_id: input.organization_id,
            remote_document_id: Some(&active_orphan_doc_id),
            keep_queued_update: false,
            sync_failure: DocumentSyncFailure::None,
        },
        key,
        ts,
    )?;
    unlink_to_orphan(
        storage,
        &active_orphan,
        Some(&active_orphan_doc_id),
        input.organization_id,
    )?;

    let detached_orphan_doc_id =
        derive_seed_uuid(key, SYNC_REFUSALS_NAMESPACE, "doc-id/detached-orphan")?;
    let detached_orphan = create_offline_loro_note(
        storage,
        &OfflineNoteSpec {
            key: "detached-orphan",
            title: "Former Team Runbook (Detached Org)",
            body: "Preserved document from an organization whose membership was revoked. Cross-org Save a copy to... is enabled in Recovery.",
            container_id: input.target_folder_id,
            organization_id: detached_org,
            remote_document_id: Some(&detached_orphan_doc_id),
            keep_queued_update: false,
            sync_failure: DocumentSyncFailure::None,
        },
        key,
        ts,
    )?;
    unlink_to_orphan(
        storage,
        &detached_orphan,
        Some(&detached_orphan_doc_id),
        detached_org,
    )?;
    Ok((active_orphan, detached_orphan))
}

fn seed_retained_folder<S: StoragePort + ?Sized>(
    storage: &mut S,
    key: &[u8],
    detached_org: &str,
    ts: &str,
) -> Result<String, SeedError> {
    let retained_folder_id =
        derive_seed_uuid(key, SYNC_REFUSALS_NAMESPACE, "folder/detached-retained")?;
    let meta_doc = create_document(format!("retained:{retained_folder_id}").as_bytes())?;
    meta_doc
        .get_map("container")
        .insert("name", "Former Team Retained Folder")
        .map_err(EngineCrdtError::from)?;
    meta_doc.commit();
    let meta_snap_b64 = encode_base64(&export_full_history_snapshot(&meta_doc)?);
    let meta_updates = export_all_updates(&meta_doc)?;
    let meta_info = get_import_blob_metadata(&meta_updates)?;
    let meta_vv = encode_version_vector(&meta_doc);
    save_checkpoint_or_conflict(
        storage,
        &DocumentHistoryCheckpoint {
            app_kind: "container-metadata".to_owned(),
            local_id: retained_folder_id.clone(),
            snapshot: meta_snap_b64,
            end_version_vector: meta_vv,
            revision: "retained-folder".to_owned(),
            updated_at: ts.to_owned(),
        },
    )?;
    exec_raw(
        storage,
        r#"INSERT OR REPLACE INTO "dormant_container_metadata" (container_id, organization_id, retained_at) VALUES (?1, ?2, ?3)"#,
        vec![
            SqlValue::Text(retained_folder_id.clone()),
            SqlValue::Text(detached_org.to_owned()),
            SqlValue::Text(ts.to_owned()),
        ],
    )?;
    exec_raw(
        storage,
        r#"DELETE FROM "document_history_updates" WHERE app_kind = 'container-metadata' AND local_id = ?1"#,
        vec![SqlValue::Text(retained_folder_id.clone())],
    )?;
    let outbox_row = DocumentHistoryUpdate {
        id: derive_seed_uuid(key, SYNC_REFUSALS_NAMESPACE, "retained-folder-outbox-row")?,
        app_kind: "container-metadata".to_owned(),
        local_id: retained_folder_id.clone(),
        update_data: encode_base64(&meta_updates),
        created_at: ts.to_owned(),
        state: HistoryUpdateState::Outbox {
            update_id: derive_seed_uuid(
                key,
                SYNC_REFUSALS_NAMESPACE,
                "retained-folder-outbox-update",
            )?,
            partial: Some(PartialVersionRange {
                start_version_vector: meta_info.partial_start_version_vector,
                end_version_vector: meta_info.partial_end_version_vector,
            }),
            rekey_count: 0,
        },
    };
    append_history_updates(storage, &[outbox_row])?;
    exec_raw(
        storage,
        r#"DELETE FROM "containers" WHERE id = ?1"#,
        vec![SqlValue::Text(retained_folder_id.clone())],
    )?;
    Ok(retained_folder_id)
}

fn seed_detached_pending_move<S: StoragePort + ?Sized>(
    storage: &mut S,
    key: &[u8],
    detached_org: &str,
    ts: &str,
) -> Result<String, SeedError> {
    let pending_move_id =
        derive_seed_uuid(key, SYNC_REFUSALS_NAMESPACE, "folder/detached-pending-move")?;
    let missing_parent_id = derive_seed_uuid(
        key,
        SYNC_REFUSALS_NAMESPACE,
        "folder/missing-detached-parent",
    )?;
    upsert_container(
        storage,
        &ContainerRecord {
            id: pending_move_id.clone(),
            organization_id: detached_org.to_owned(),
            parent_id: Some(missing_parent_id.clone()),
            system_slot: None,
            metadata_document_id: None,
            effective_access_level: "admin".to_owned(),
            display_name: Some("Detached Pending Folder Move".to_owned()),
            icon: None,
            root_lane_member: false,
            local_created_at: ts.to_owned(),
            local_updated_at: ts.to_owned(),
            server_created_at: None,
            server_updated_at: None,
        },
    )?;
    upsert_local_intent(
        storage,
        &LocalIntentRecord {
            id: derive_seed_uuid(key, SYNC_REFUSALS_NAMESPACE, "intent/detached-folder-move")?,
            lane: LocalIntentLane::ContainerMove,
            intent_type: "container.move".to_owned(),
            subject_id: pending_move_id.clone(),
            local_id: None,
            target_container_id: missing_parent_id,
            source_container_id: Some(derive_seed_uuid(
                key,
                SYNC_REFUSALS_NAMESPACE,
                "folder/detached-old-root",
            )?),
            replace_linked_containers: false,
            remote_container_id: None,
            remote_metadata_document_id: None,
            remote_metadata_access_state_hash: None,
            sync_status: LocalIntentSyncStatus::Blocked,
            hold: LocalIntentHold::None,
            failure_code: Some("missing_local_container".to_owned()),
            last_error: Some(
                "Container move intent references a missing destination parent container"
                    .to_owned(),
            ),
            last_attempted_at: Some(ts.to_owned()),
            created_at: ts.to_owned(),
            updated_at: ts.to_owned(),
        },
    )?;
    Ok(pending_move_id)
}

fn seed_remotely_purged_fixture<S: StoragePort + ?Sized>(
    storage: &mut S,
    input: &SeedSyncRefusalsLocalInput<'_>,
    detached_org: &str,
    ts: &str,
) -> Result<String, SeedError> {
    let key = input.signing_private_key;
    let purged_doc_id = derive_seed_uuid(key, SYNC_REFUSALS_NAMESPACE, "doc-id/remotely-purged")?;
    let remotely_purged = create_offline_loro_note(
        storage,
        &OfflineNoteSpec {
            key: "remotely-purged",
            title: "Purged Spec (Preserved Offline Edits)",
            body: "Offline edits preserved locally after another device permanently purged this document from Trash.",
            container_id: input.target_folder_id,
            organization_id: detached_org,
            remote_document_id: Some(&purged_doc_id),
            keep_queued_update: true,
            sync_failure: DocumentSyncFailure::RemotelyPurged {
                message: "This document was permanently deleted on another device. Your offline edits are preserved locally.".to_owned(),
                attempted_at: ts.to_owned(),
            },
        },
        key,
        ts,
    )?;
    unlink_to_orphan(
        storage,
        &remotely_purged,
        Some(&purged_doc_id),
        detached_org,
    )?;
    Ok(remotely_purged)
}

pub(super) fn seed_quarantined_document<S: StoragePort + ?Sized>(
    storage: &mut S,
    held_container_id: &str,
    organization_id: &str,
    signing_private_key: &[u8],
    ts: &str,
) -> Result<String, SeedError> {
    let verdict_doc_id = derive_seed_uuid(
        signing_private_key,
        SYNC_REFUSALS_NAMESPACE,
        "doc-id/incoming-quarantined",
    )?;
    let local_id = create_offline_loro_note(
        storage,
        &OfflineNoteSpec {
            key: "incoming-quarantined",
            title: "Refusal: Incoming Update Quarantined",
            body: "Open Document Info to inspect 2 voided incoming updates and 1 peer preemption notice.",
            container_id: held_container_id,
            organization_id,
            remote_document_id: None,
            keep_queued_update: false,
            sync_failure: DocumentSyncFailure::Failed {
                code: Some("incoming_update_quarantined".to_owned()),
                message: "Two incoming updates failed cryptographic or history verification and were quarantined.".to_owned(),
                attempted_at: ts.to_owned(),
            },
        },
        signing_private_key,
        ts,
    )?;
    exec_raw(
        storage,
        r#"INSERT OR REPLACE INTO "document_void_updates"
             (app_kind, local_id, document_id, update_id, stage, message, attempts, judge, voided_at)
           VALUES
             ('documents', ?1, ?2, ?3, 'payload', 'Declared operation span did not match decrypted Loro payload.', NULL, 'seed-judge-v1', ?4),
             ('documents', ?1, ?2, ?5, 'payload', 'Incoming update conflicted with previously accepted history.', NULL, 'seed-judge-v1', ?4)"#,
        vec![
            SqlValue::Text(local_id.clone()),
            SqlValue::Text(verdict_doc_id.clone()),
            SqlValue::Text(derive_seed_uuid(
                signing_private_key,
                SYNC_REFUSALS_NAMESPACE,
                "void/1",
            )?),
            SqlValue::Text(ts.to_owned()),
            SqlValue::Text(derive_seed_uuid(
                signing_private_key,
                SYNC_REFUSALS_NAMESPACE,
                "void/2",
            )?),
        ],
    )?;
    exec_raw(
        storage,
        r#"INSERT OR REPLACE INTO "document_peer_preemptions"
             (app_kind, local_id, document_id, update_id, peer_id, writer_user_id, author_fingerprint, noticed_at)
           VALUES ('documents', ?1, ?2, ?3, 'seed-peer-1', ?4, 'a1b2c3d4e5f6', ?5)"#,
        vec![
            SqlValue::Text(local_id.clone()),
            SqlValue::Text(verdict_doc_id),
            SqlValue::Text(derive_seed_uuid(
                signing_private_key,
                SYNC_REFUSALS_NAMESPACE,
                "preemption/1",
            )?),
            SqlValue::Text(derive_seed_uuid(
                signing_private_key,
                SYNC_REFUSALS_NAMESPACE,
                "peer-writer-user",
            )?),
            SqlValue::Text(ts.to_owned()),
        ],
    )?;
    Ok(local_id)
}
