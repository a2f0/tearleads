use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::documents::{
    DocumentProjectionRecord, DocumentRecord, DocumentSyncFailure, get_document_projection,
    replace_document_container_links, upsert_document, upsert_document_projection,
};
use tearleads_client::repos::history::{
    DocumentHistoryCheckpoint, list_queued_history_updates, save_history_checkpoint_cas,
};
use tearleads_client::repos::tombstone_holds::{
    ContainerDocumentTombstoneHold, save_tombstone_hold,
};
use tearleads_core::canonical::StringSet;

use crate::crdt::document_shape::DocumentAttachment;
use crate::crdt::{
    create_document_with_peer_id, decode_base64, empty_version_vector, encode_base64,
    encode_version_vector, export_all_updates, get_import_blob_metadata,
};
use crate::editing::{
    CONTAINER_METADATA_APP_KIND, DOCUMENTS_APP_KIND, DocumentSessionCommitMode,
    DocumentSessionEdit, DocumentSessionManager, EditingError, LocalProjectionCoordinator,
    LocalProjectionReconcileReason, OpenDocumentSessionOptions, PendingDownloadObjectKind,
    PendingDownloadQueueItem, PendingDownloadReason, ProjectionContainerNode,
    compute_container_metadata_ready, discard_recovery_folder,
    has_remote_backed_container_membership_growth, list_pending_downloads, list_recovery_folders,
    set_container_primary_document,
};
use crate::sync::RecordWriter;
use crate::test_support::{TempTestDir, TestRng, note_projection, open_chacha_db};

const WRITER: RecordWriter = RecordWriter {
    peer_id: 601,
    peer_salt: None,
    new_row_salt: None,
};

fn insert_container(
    conn: &mut tearleads_sqlite::NativeSqliteConnection,
    id: &str,
    name: &str,
    access: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    upsert_container(
        conn,
        &ContainerRecord {
            id: id.to_owned(),
            organization_id: "org-1".to_owned(),
            parent_id: None,
            metadata_document_id: None,
            system_slot: None,
            display_name: Some(name.to_owned()),
            icon: None,
            effective_access_level: access.to_owned(),
            root_lane_member: true,
            local_created_at: "2026-04-01T00:00:00Z".to_owned(),
            local_updated_at: "2026-04-01T00:00:00Z".to_owned(),
            server_created_at: None,
            server_updated_at: None,
        },
    )?;
    Ok(())
}

fn seed_unhydrated_shell(
    conn: &mut tearleads_sqlite::NativeSqliteConnection,
    local_id: &str,
    document_id: &str,
    container_id: &str,
    title: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    let _ = upsert_document(
        conn,
        &DocumentRecord {
            app_kind: DOCUMENTS_APP_KIND.to_owned(),
            local_id: local_id.to_owned(),
            document_id: Some(document_id.to_owned()),
            access_epoch: 1,
            access_state_hash: None,
            effective_access_level: "write".to_owned(),
            last_commit_lsn: None,
            pending_base_version: None,
            pull_continuation: None,
            peer_salt: None,
            committed_version: None,
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: String::new(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: "2026-04-01T00:00:00Z".to_owned(),
        },
    )?;
    upsert_document_projection(
        conn,
        &DocumentProjectionRecord {
            local_id: local_id.to_owned(),
            document_id: Some(document_id.to_owned()),
            container_id: Some(container_id.to_owned()),
            organization_id: Some("org-1".to_owned()),
            document_kind: "note".to_owned(),
            icon: None,
            title: title.to_owned(),
            updated_at: "2026-04-01T00:00:00Z".to_owned(),
        },
        "",
        None,
    )?;
    Ok(())
}

#[test]
fn local_projection_coordinator_signals_primer_hydrated_filter_and_primary_doc()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = TempTestDir::new("editing-local-proj");
    let mut conn = open_chacha_db(&dir, "proj.db", 0x32);
    let mut rng = TestRng(9);
    insert_container(&mut conn, "c-work", "Work", "admin")?;
    insert_container(&mut conn, "c-ro", "ReadOnly", "read")?;

    let mut mgr = DocumentSessionManager::new();
    let mut opts = OpenDocumentSessionOptions::new("doc-hyd", 600, "2026-04-01T00:00:00Z");
    opts.document_id = Some("srv-hyd".to_owned());
    opts.container_id = Some("c-work".to_owned());
    opts.organization_id = Some("org-1".to_owned());
    opts.create_if_missing = true;
    opts.initial_text = Some("Hydrated".to_owned());
    let _ = mgr.open_session(&mut conn, &mut rng, &opts)?;
    seed_unhydrated_shell(&mut conn, "doc-shell", "srv-shell", "c-work", "Shell")?;

    assert!(compute_container_metadata_ready(None, None));
    assert!(!compute_container_metadata_ready(Some("m1"), Some("")));
    assert!(!compute_container_metadata_ready(
        Some("m1"),
        Some(&empty_version_vector())
    ));
    assert!(compute_container_metadata_ready(Some("m1"), Some("AQ==")));

    let mut coord = LocalProjectionCoordinator::new();
    let active_sig = coord.set_active_container(Some("c-work".to_owned()));
    assert_eq!(active_sig.len(), 1);
    assert_eq!(
        active_sig.first().map(|s| s.reason),
        Some(LocalProjectionReconcileReason::ActiveChanged)
    );

    coord.begin_foreground_activity();
    let _ = coord.update_runtime(true, Some("org-1".to_owned()), true, 1, None);
    let hyd_sigs = coord.hydrate_from_storage(&mut conn, false)?;
    assert!(
        hyd_sigs
            .iter()
            .any(|s| s.reason == LocalProjectionReconcileReason::Hydrated)
    );
    assert!(
        !hyd_sigs
            .iter()
            .any(|s| s.reason == LocalProjectionReconcileReason::IdleBackfill)
    );

    let released = coord.end_foreground_activity();
    assert!(
        released
            .iter()
            .any(|s| s.reason == LocalProjectionReconcileReason::IdleBackfill)
    );

    let paused = StringSet::from(["org-1".to_owned()]);
    assert_eq!(
        coord.identify_discovered_documents_to_prime(&paused),
        Vec::new()
    );
    let targets = coord.identify_discovered_documents_to_prime(&StringSet::new());
    assert!(
        targets
            .iter()
            .any(|t| t.local_id == "doc-shell" && t.needs_initial_pull)
    );
    assert!(
        targets
            .iter()
            .any(|t| t.local_id == "doc-hyd" && !t.needs_initial_pull)
    );

    let hyd_only = coord.load_container_delta(&mut conn, "c-work", true)?;
    assert_eq!(hyd_only.document_summaries.len(), 1);
    assert_eq!(
        hyd_only
            .document_summaries
            .first()
            .map(|s| s.local_id.as_str()),
        Some("doc-hyd")
    );
    verify_growth_and_primary_doc(&mut conn, &mut rng)
}

fn verify_growth_and_primary_doc(
    conn: &mut tearleads_sqlite::NativeSqliteConnection,
    rng: &mut TestRng,
) -> Result<(), Box<dyn std::error::Error>> {
    let node_local = ProjectionContainerNode {
        id: "c-new".to_owned(),
        organization_id: "org-1".to_owned(),
        parent_id: None,
        metadata_document_id: None,
        system_slot: None,
        name: "Local".to_owned(),
        icon: None,
        primary_document_id: None,
        effective_access_level: "admin".to_owned(),
        root_lane_member: true,
        metadata_ready: true,
    };
    let mut node_remote = node_local.clone();
    node_remote.metadata_document_id = Some("meta-1".to_owned());
    assert!(has_remote_backed_container_membership_growth(
        &[node_local],
        &[node_remote],
        Some("org-1"),
        None,
    ));

    let updated = set_container_primary_document(
        conn,
        rng,
        "c-work",
        Some("srv-hyd"),
        &WRITER,
        "2026-04-01T00:05:00Z",
    )?;
    assert_eq!(updated.primary_document_id.as_deref(), Some("srv-hyd"));

    // Updating primaryDocumentId a second time emits an incremental delta (not full history).
    let cleared =
        set_container_primary_document(conn, rng, "c-work", None, &WRITER, "2026-04-01T00:05:01Z")?;
    assert!(cleared.primary_document_id.is_none());
    let outbox_rows = list_queued_history_updates(conn, CONTAINER_METADATA_APP_KIND, "c-work")?;
    assert_eq!(outbox_rows.len(), 2);
    let second = outbox_rows.last().ok_or("missing second outbox row")?;
    let second_bytes = decode_base64(&second.update_data)?;
    let second_meta = get_import_blob_metadata(&second_bytes)?;
    assert_ne!(
        second_meta.partial_start_version_vector,
        empty_version_vector()
    );
    assert!(matches!(
        set_container_primary_document(
            conn,
            rng,
            "c-work",
            Some("srv-shell"),
            &WRITER,
            "2026-04-01T00:05:01Z",
        ),
        Err(EditingError::PrimaryDocumentUnavailable { .. })
    ));
    assert!(matches!(
        set_container_primary_document(
            conn,
            rng,
            "c-ro",
            Some("srv-hyd"),
            &WRITER,
            "2026-04-01T00:05:02Z",
        ),
        Err(EditingError::ReadOnlyAccess(_))
    ));
    Ok(())
}

/// A note in `c-dormant`. A listing has hidden it in the next folder that it is linked to.
fn add_note_of_lost_folder(
    conn: &mut tearleads_sqlite::NativeSqliteConnection,
) -> Result<(), Box<dyn std::error::Error>> {
    let at = "2026-04-01T00:00:00Z";
    let links = ["c-dormant", "c-hidden", "c-live"];
    replace_document_container_links(conn, "srv-note", &links, at)?;
    save_tombstone_hold(
        conn,
        &ContainerDocumentTombstoneHold {
            document_id: "srv-note".to_owned(),
            container_id: "c-hidden".to_owned(),
            tombstoned_at: at.to_owned(),
            attempts: 0,
            hidden: true,
            updated_at: at.to_owned(),
        },
    )?;
    let note = note_projection("doc-note", "srv-note", "c-dormant", at);
    upsert_document_projection(conn, &note, "", None)?;
    Ok(())
}

fn seed_discard_intent_fixtures(
    conn: &mut tearleads_sqlite::NativeSqliteConnection,
) -> Result<(), Box<dyn std::error::Error>> {
    let _ = conn.exec(&SqlQuery {
        sql: r#"INSERT INTO "local_intents"
                (id, lane, intent_type, subject_id, local_id, target_container_id, sync_status, failure_code, created_at, updated_at)
                VALUES
                  ('intent-self-create', 'container.create', 'container_create', 'c-dormant', NULL, 'c-live', 'pending', NULL, '2026-04-01T00:05:00Z', '2026-04-01T00:05:00Z'),
                  ('intent-child-create', 'container.create', 'container_create', 'c-child', NULL, 'c-dormant', 'pending', NULL, '2026-04-01T00:05:00Z', '2026-04-01T00:05:00Z'),
                  ('intent-other-move', 'container.move', 'container_move', 'c-mover', NULL, 'c-dormant', 'pending', NULL, '2026-04-01T00:05:00Z', '2026-04-01T00:05:00Z'),
                  ('intent-discarded-target', 'document.placement', 'document_link_set', 'doc-a', 'local-a', 'c-live', 'pending', NULL, '2026-04-01T00:05:00Z', '2026-04-01T00:05:00Z'),
                  ('intent-multi-target', 'document.placement', 'document_link_set', 'doc-m', 'local-m', 'c-dormant', 'pending', NULL, '2026-04-01T00:05:00Z', '2026-04-01T00:05:00Z'),
                  ('intent-reconciled-other', 'document.placement', 'document_link_set', 'doc-b', 'local-b', 'c-other', 'blocked', 'placement_reconciled', '2026-04-01T00:05:00Z', '2026-04-01T00:05:00Z')"#
            .to_owned(),
        bindings: Vec::new(),
    })?;
    let _ = conn.exec(&SqlQuery {
        sql: r#"INSERT INTO "document_intent_link_targets"
                (intent_id, operation, container_id)
                VALUES
                  ('intent-discarded-target', 'link', 'c-dormant'),
                  ('intent-multi-target', 'link', 'c-dormant'),
                  ('intent-multi-target', 'link', 'c-live')"#
            .to_owned(),
        bindings: Vec::new(),
    })?;
    Ok(())
}

type IntentTarget = (String, Option<String>);

fn remaining_intent_targets(
    conn: &mut tearleads_sqlite::NativeSqliteConnection,
) -> Result<Vec<IntentTarget>, Box<dyn std::error::Error>> {
    Ok(conn
        .exec(&SqlQuery {
            sql: r#"SELECT id, target_container_id FROM "local_intents" ORDER BY id"#.to_owned(),
            bindings: Vec::new(),
        })?
        .rows
        .into_iter()
        .filter_map(|row| {
            let id = match row.columns.get("id") {
                Some(tearleads_client::ports::SqlValue::Text(id)) => id.clone(),
                _ => return None,
            };
            let target = match row.columns.get("target_container_id") {
                Some(tearleads_client::ports::SqlValue::Text(t)) => Some(t.clone()),
                _ => None,
            };
            Some((id, target))
        })
        .collect())
}

#[test]
fn recovery_folders_and_pending_downloads_work_end_to_end() -> Result<(), Box<dyn std::error::Error>>
{
    let dir = TempTestDir::new("editing-recovery-dl");
    let mut conn = open_chacha_db(&dir, "rec.db", 0x33);
    insert_container(&mut conn, "c-live", "Live", "admin")?;

    let _ = conn.exec(&SqlQuery {
        sql: r#"INSERT INTO "dormant_container_metadata"
                (container_id, organization_id, retained_at)
                VALUES ('c-dormant', 'org-1', '2026-04-01T00:00:00Z')"#
            .to_owned(),
        bindings: Vec::new(),
    })?;
    let meta_doc = create_document_with_peer_id(710)?;
    meta_doc
        .get_map("container")
        .insert("name", "Lost Folder")?;
    meta_doc.commit();
    let meta_vv = encode_version_vector(&meta_doc);
    let meta_bytes = export_all_updates(&meta_doc)?;
    let _ = upsert_document(
        &mut conn,
        &DocumentRecord {
            app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
            local_id: "c-dormant".to_owned(),
            document_id: Some("meta-d1".to_owned()),
            access_epoch: 1,
            access_state_hash: None,
            effective_access_level: "admin".to_owned(),
            last_commit_lsn: None,
            pending_base_version: None,
            pull_continuation: None,
            peer_salt: None,
            committed_version: None,
            recovery_generation: 0,
            recovery_document_id: None,
            snapshot_end_version: meta_vv.clone(),
            restored_from_backup: false,
            sync_failure: DocumentSyncFailure::None,
            updated_at: "2026-04-01T00:00:00Z".to_owned(),
        },
    )?;
    let _ = save_history_checkpoint_cas(
        &mut conn,
        &DocumentHistoryCheckpoint {
            app_kind: CONTAINER_METADATA_APP_KIND.to_owned(),
            local_id: "c-dormant".to_owned(),
            snapshot: encode_base64(&meta_bytes),
            end_version_vector: meta_vv,
            revision: "rev-d1".to_owned(),
            updated_at: "2026-04-01T00:00:00Z".to_owned(),
        },
        None,
    )?;
    add_note_of_lost_folder(&mut conn)?;
    seed_discard_intent_fixtures(&mut conn)?;
    let folders = list_recovery_folders(&mut conn, Some("org-1"), None)?;
    assert_eq!(folders.len(), 1);
    let f = folders.first().ok_or("missing recovery folder")?;
    assert_eq!(f.container_id, "c-dormant");
    assert_eq!(f.name, "Lost Folder");

    assert!(!discard_recovery_folder(
        &mut conn,
        "c-dormant",
        "org-1",
        "wrong-rev",
        "2026-04-01T00:10:00Z",
    )?);
    assert!(discard_recovery_folder(
        &mut conn,
        "c-dormant",
        "org-1",
        &f.revision,
        "2026-04-01T00:10:01Z",
    )?);
    assert_eq!(
        list_recovery_folders(&mut conn, Some("org-1"), None)?,
        Vec::new()
    );
    assert_eq!(
        remaining_intent_targets(&mut conn)?,
        vec![
            (
                "intent-child-create".to_owned(),
                Some("c-dormant".to_owned())
            ),
            ("intent-multi-target".to_owned(), Some("c-live".to_owned())),
            ("intent-other-move".to_owned(), Some("c-dormant".to_owned())),
            (
                "intent-reconciled-other".to_owned(),
                Some("c-other".to_owned()),
            ),
        ]
    );
    let folder = get_document_projection(&mut conn, "doc-note")?.and_then(|note| note.container_id);
    assert_eq!(folder.as_deref(), Some("c-live"));
    Ok(())
}

#[test]
fn pending_downloads_lists_unhydrated_shells_and_unheld_attachments()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = TempTestDir::new("editing-pending-dl");
    let mut conn = open_chacha_db(&dir, "dl.db", 0x34);
    let mut rng = TestRng(15);
    insert_container(&mut conn, "c-live", "Live", "admin")?;
    seed_unhydrated_shell(
        &mut conn,
        "doc-unhyd",
        "srv-unhyd",
        "c-live",
        "Pending Shell",
    )?;

    let mut mgr = DocumentSessionManager::new();
    let mut opts = OpenDocumentSessionOptions::new("doc-att", 700, "2026-04-01T00:01:00Z");
    opts.document_id = Some("srv-att".to_owned());
    opts.container_id = Some("c-live".to_owned());
    opts.create_if_missing = true;
    let _ = mgr.open_session(&mut conn, &mut rng, &opts)?;
    let _ = mgr.apply_edit(
        &mut conn,
        &mut rng,
        "doc-att",
        &DocumentSessionEdit::AddAttachments {
            attachments: vec![DocumentAttachment {
                slot_id: "s-missing".to_owned(),
                name: "report.pdf".to_owned(),
                mime_type: Some("application/pdf".to_owned()),
                byte_length: 1024,
                content_sha256: "ee".repeat(32),
            }],
            settle_deferred_initial_update: false,
        },
        DocumentSessionCommitMode::Immediate,
        "2026-04-01T00:01:10Z",
    )?;

    let queue = list_pending_downloads(&mut conn)?;
    assert!(queue.iter().any(|item| matches!(
        item,
        PendingDownloadQueueItem::Content {
            local_id,
            object_kind: PendingDownloadObjectKind::Document,
            reason: PendingDownloadReason::Initial,
            ..
        } if local_id == "doc-unhyd"
    )));
    assert!(queue.iter().any(|item| matches!(
        item,
        PendingDownloadQueueItem::Attachment {
            local_id,
            slot_id,
            file_name,
            ..
        } if local_id == "doc-att" && slot_id == "s-missing" && file_name == "report.pdf"
    )));
    Ok(())
}
