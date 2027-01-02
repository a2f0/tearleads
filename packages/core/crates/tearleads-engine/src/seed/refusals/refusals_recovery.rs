//! Recovery (orphans, dormant folder, detached move, `remotely_purged`) and
//! quarantined-verdict local sync-refusal fixtures.

use tearleads_client::ports::StoragePort;
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::documents::DocumentSyncFailure;
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, append_history_updates,
};
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentRecord, upsert_local_intent};

use crate::crdt::{
    EngineCrdtError, create_document, encode_base64, encode_version_vector, export_all_updates,
    export_full_history_snapshot, get_import_blob_metadata,
};

use super::SeedError;
use super::refusals_writer::{FixtureWriter, OfflineNoteSpec};

/// The IDs of what Recovery shows.
pub(super) struct RecoveryFixtures {
    pub(super) active_orphan: String,
    pub(super) detached_orphan: String,
    pub(super) retained_folder: String,
    pub(super) pending_move: String,
    pub(super) remotely_purged: String,
}

pub(super) fn seed_recovery_fixtures<S: StoragePort + ?Sized>(
    writer: &mut FixtureWriter<'_, S>,
    folder_id: &str,
    active_org: &str,
    detached_org: &str,
) -> Result<RecoveryFixtures, SeedError> {
    let document_id = writer.id("doc-id/active-orphan")?;
    let active_orphan = writer.orphan_note(&OfflineNoteSpec {
        key: "active-orphan",
        title: "Orphaned Note (Active Org)",
        body: "Orphaned local copy inside your personal organization. Use Save a copy to... or Discard from Recovery.",
        container_id: folder_id,
        organization_id: active_org,
        remote_document_id: Some(&document_id),
        keep_queued_update: false,
        sync_failure: DocumentSyncFailure::None,
    })?;
    let document_id = writer.id("doc-id/detached-orphan")?;
    let detached_orphan = writer.orphan_note(&OfflineNoteSpec {
        key: "detached-orphan",
        title: "Former Team Runbook (Detached Org)",
        body: "Preserved document from an organization whose membership was revoked. Cross-org Save a copy to... is enabled in Recovery.",
        container_id: folder_id,
        organization_id: detached_org,
        remote_document_id: Some(&document_id),
        keep_queued_update: false,
        sync_failure: DocumentSyncFailure::None,
    })?;
    let retained_folder = seed_retained_folder(writer, detached_org)?;
    let pending_move = seed_detached_pending_move(writer, detached_org)?;
    let document_id = writer.id("doc-id/remotely-purged")?;
    let remotely_purged = writer.orphan_note(&OfflineNoteSpec {
        key: "remotely-purged",
        title: "Purged Spec (Preserved Offline Edits)",
        body: "Offline edits preserved locally after another device permanently purged this document from Trash.",
        container_id: folder_id,
        organization_id: detached_org,
        remote_document_id: Some(&document_id),
        keep_queued_update: true,
        sync_failure: DocumentSyncFailure::RemotelyPurged {
            message: "This document was permanently deleted on another device. Your offline edits are preserved locally.".to_owned(),
            attempted_at: writer.ts.to_owned(),
        },
    })?;
    Ok(RecoveryFixtures {
        active_orphan,
        detached_orphan,
        retained_folder,
        pending_move,
        remotely_purged,
    })
}

fn seed_retained_folder<S: StoragePort + ?Sized>(
    writer: &mut FixtureWriter<'_, S>,
    detached_org: &str,
) -> Result<String, SeedError> {
    let folder_id = writer.id("folder/detached-retained")?;
    let meta_doc = create_document(format!("retained:{folder_id}").as_bytes())?;
    meta_doc
        .get_map("container")
        .insert("name", "Former Team Retained Folder")
        .map_err(EngineCrdtError::from)?;
    meta_doc.commit();
    let meta_snapshot = export_full_history_snapshot(&meta_doc)?;
    let meta_updates = export_all_updates(&meta_doc)?;
    let meta_info = get_import_blob_metadata(&meta_updates)?;
    writer.save_checkpoint(
        "container-metadata",
        &folder_id,
        (&meta_snapshot, encode_version_vector(&meta_doc)),
        "retained-folder".to_owned(),
    )?;
    let retained_at = writer.ts;
    writer.exec(
        r#"INSERT OR REPLACE INTO "dormant_container_metadata" (container_id, organization_id, retained_at) VALUES (?1, ?2, ?3)"#,
        &[&folder_id, detached_org, retained_at],
    )?;
    writer.exec(
        r#"DELETE FROM "document_history_updates" WHERE app_kind = 'container-metadata' AND local_id = ?1"#,
        &[&folder_id],
    )?;
    let outbox_row = DocumentHistoryUpdate {
        id: writer.id("retained-folder-outbox-row")?,
        app_kind: "container-metadata".to_owned(),
        local_id: folder_id.clone(),
        update_data: encode_base64(&meta_updates),
        created_at: writer.ts.to_owned(),
        state: HistoryUpdateState::Outbox {
            update_id: writer.id("retained-folder-outbox-update")?,
            partial: Some(PartialVersionRange {
                start_version_vector: meta_info.partial_start_version_vector,
                end_version_vector: meta_info.partial_end_version_vector,
            }),
            rekey_count: 0,
        },
    };
    append_history_updates(writer.storage, &[outbox_row])?;
    writer.exec(r#"DELETE FROM "containers" WHERE id = ?1"#, &[&folder_id])?;
    Ok(folder_id)
}

fn seed_detached_pending_move<S: StoragePort + ?Sized>(
    writer: &mut FixtureWriter<'_, S>,
    detached_org: &str,
) -> Result<String, SeedError> {
    let folder_id = writer.id("folder/detached-pending-move")?;
    let missing_parent_id = writer.id("folder/missing-detached-parent")?;
    upsert_container(
        writer.storage,
        &ContainerRecord {
            parent_id: Some(missing_parent_id.clone()),
            display_name: Some("Detached Pending Folder Move".to_owned()),
            ..ContainerRecord::new(&folder_id, detached_org, "admin", writer.ts)
        },
    )?;
    let refused = LocalIntentRecord {
        source_container_id: Some(writer.id("folder/detached-old-root")?),
        ..writer.refused_intent(
            "intent/detached-folder-move",
            (LocalIntentLane::ContainerMove, "container.move"),
            &folder_id,
            &missing_parent_id,
            "missing_local_container",
            "Container move intent references a missing destination parent container",
        )?
    };
    upsert_local_intent(writer.storage, &refused)?;
    Ok(folder_id)
}

pub(super) fn seed_quarantined_document<S: StoragePort + ?Sized>(
    writer: &mut FixtureWriter<'_, S>,
    held_container_id: &str,
    organization_id: &str,
) -> Result<String, SeedError> {
    let document_id = writer.id("doc-id/incoming-quarantined")?;
    let local_id = writer.note(&OfflineNoteSpec {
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
            attempted_at: writer.ts.to_owned(),
        },
    })?;
    let noticed_at = writer.ts;
    let (first, second) = (writer.id("void/1")?, writer.id("void/2")?);
    writer.exec(
        r#"INSERT OR REPLACE INTO "document_void_updates"
             (app_kind, local_id, document_id, update_id, stage, message, attempts, judge, voided_at)
           VALUES
             ('documents', ?1, ?2, ?3, 'payload', 'Declared operation span did not match decrypted Loro payload.', NULL, 'seed-judge-v1', ?4),
             ('documents', ?1, ?2, ?5, 'payload', 'Incoming update conflicted with previously accepted history.', NULL, 'seed-judge-v1', ?4)"#,
        &[&local_id, &document_id, &first, noticed_at, &second],
    )?;
    let (preempted, peer_writer) = (writer.id("preemption/1")?, writer.id("peer-writer-user")?);
    writer.exec(
        r#"INSERT OR REPLACE INTO "document_peer_preemptions"
             (app_kind, local_id, document_id, update_id, peer_id, writer_user_id, author_fingerprint, noticed_at)
           VALUES ('documents', ?1, ?2, ?3, 'seed-peer-1', ?4, 'a1b2c3d4e5f6', ?5)"#,
        &[&local_id, &document_id, &preempted, &peer_writer, noticed_at],
    )?;
    Ok(local_id)
}
