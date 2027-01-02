use tearleads_client::ports::{SqlQuery, StoragePort as _};
use tearleads_client::repos::containers::upsert_container;
use tearleads_client::repos::documents::{
    DocumentRecord, get_document_projection, replace_document_container_links, upsert_document,
    upsert_document_projection,
};
use tearleads_client::repos::history::{list_queued_history_updates, save_history_checkpoint_cas};
use tearleads_client::repos::tombstone_holds::{
    ContainerDocumentTombstoneHold, save_tombstone_hold,
};

use super::session_fixture::{CREATED_AT, EditingDevice, TestResult, checkpoint, file, note_in};
use crate::crdt::{
    create_document_with_peer_id, decode_base64, empty_version_vector, encode_version_vector,
    export_all_updates, get_import_blob_metadata,
};
use crate::editing::local_projection_queries::{
    ProjectionContainerNode, compute_container_metadata_ready,
};
use crate::editing::{
    CONTAINER_METADATA_APP_KIND, DOCUMENTS_APP_KIND, DocumentSessionEdit, EditingError,
    OpenDocumentSessionOptions, PendingDownloadObjectKind, PendingDownloadQueueItem,
    PendingDownloadReason, discard_recovery_folder, list_pending_downloads, list_recovery_folders,
    set_container_primary_document,
};
use crate::sync::RecordWriter;
use crate::test_support::{
    TempTestDir, local_folder, note_projection, open_chacha_db, seed_document_stub, synced_document,
};

fn seed_unhydrated_shell(
    conn: &mut tearleads_sqlite::NativeSqliteConnection,
    local_id: &str,
    document_id: &str,
    container_id: &str,
) -> TestResult {
    seed_document_stub(conn, DOCUMENTS_APP_KIND, local_id, document_id);
    upsert_document_projection(
        conn,
        &note_projection(local_id, document_id, container_id, CREATED_AT),
        "",
        None,
    )?;
    Ok(())
}

fn set_primary(
    dev: &mut EditingDevice,
    folder: &str,
    document_id: Option<&str>,
    at: &str,
) -> Result<ProjectionContainerNode, EditingError> {
    let writer = RecordWriter {
        peer_id: 601,
        peer_salt: None,
        new_row_salt: None,
    };
    set_container_primary_document(
        &mut dev.conn,
        &mut dev.rng,
        folder,
        document_id,
        &writer,
        None,
        at,
    )
}

#[test]
fn a_folder_takes_only_a_document_that_was_read_as_its_primary_one() -> TestResult {
    let mut dev = EditingDevice::new("editing-local-proj", 9, &[])?;
    dev.add_folder("c-work", "Work", "admin")?;
    dev.add_folder("c-ro", "ReadOnly", "read")?;
    let mut opts = note_in("c-work", "doc-hyd", 600, "Hydrated");
    opts.document_id = Some("srv-hyd".to_owned());
    opts.organization_id = Some("org-1".to_owned());
    let _ = dev.open(&opts)?;
    seed_unhydrated_shell(&mut dev.conn, "doc-shell", "srv-shell", "c-work")?;

    assert!(compute_container_metadata_ready(None, None));
    assert!(!compute_container_metadata_ready(Some("m1"), Some("")));
    assert!(!compute_container_metadata_ready(
        Some("m1"),
        Some(&empty_version_vector())
    ));
    assert!(compute_container_metadata_ready(Some("m1"), Some("AQ==")));

    let updated = set_primary(&mut dev, "c-work", Some("srv-hyd"), "2026-04-01T00:05:00Z")?;
    assert_eq!(updated.primary_document_id.as_deref(), Some("srv-hyd"));

    // Updating primaryDocumentId a second time emits an incremental delta (not full history).
    let cleared = set_primary(&mut dev, "c-work", None, "2026-04-01T00:05:01Z")?;
    assert!(cleared.primary_document_id.is_none());
    let outbox_rows =
        list_queued_history_updates(&mut dev.conn, CONTAINER_METADATA_APP_KIND, "c-work")?;
    assert_eq!(outbox_rows.len(), 2);
    let second = outbox_rows.last().ok_or("missing second outbox row")?;
    let second_bytes = decode_base64(&second.update_data)?;
    let second_meta = get_import_blob_metadata(&second_bytes)?;
    assert_ne!(
        second_meta.partial_start_version_vector,
        empty_version_vector()
    );
    assert!(matches!(
        set_primary(
            &mut dev,
            "c-work",
            Some("srv-shell"),
            "2026-04-01T00:05:01Z"
        ),
        Err(EditingError::PrimaryDocumentUnavailable { .. })
    ));
    assert!(matches!(
        set_primary(&mut dev, "c-ro", Some("srv-hyd"), "2026-04-01T00:05:02Z"),
        Err(EditingError::ReadOnlyAccess(_))
    ));
    Ok(())
}

/// A note in `c-dormant`. A listing has hidden it in the next folder that it is linked to.
fn add_note_of_lost_folder(conn: &mut tearleads_sqlite::NativeSqliteConnection) -> TestResult {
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

fn seed_discard_intent_fixtures(conn: &mut tearleads_sqlite::NativeSqliteConnection) -> TestResult {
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
) -> TestResult<Vec<IntentTarget>> {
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
fn recovery_folders_and_pending_downloads_work_end_to_end() -> TestResult {
    let dir = TempTestDir::new("editing-recovery-dl");
    let mut conn = open_chacha_db(&dir, "rec.db", 0x33);
    upsert_container(&mut conn, &local_folder("c-live"))?;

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
            effective_access_level: "admin".to_owned(),
            snapshot_end_version: meta_vv.clone(),
            ..synced_document(CONTAINER_METADATA_APP_KIND, "c-dormant", "meta-d1")
        },
    )?;
    let _ = save_history_checkpoint_cas(
        &mut conn,
        &checkpoint(
            CONTAINER_METADATA_APP_KIND,
            "c-dormant",
            &meta_bytes,
            &meta_vv,
            "rev-d1",
        ),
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
fn pending_downloads_lists_unhydrated_shells_and_unheld_attachments() -> TestResult {
    let mut dev = EditingDevice::new("editing-pending-dl", 15, &[])?;
    dev.add_folder("c-live", "Live", "admin")?;
    seed_unhydrated_shell(&mut dev.conn, "doc-unhyd", "srv-unhyd", "c-live")?;
    let mut opts = OpenDocumentSessionOptions::new("doc-att", 700, "2026-04-01T00:01:00Z");
    opts.document_id = Some("srv-att".to_owned());
    opts.container_id = Some("c-live".to_owned());
    let _ = dev.open(&opts)?;
    let _ = dev.save(
        "doc-att",
        &DocumentSessionEdit::AddAttachments {
            attachments: vec![file(
                "s-missing",
                "report.pdf",
                "application/pdf",
                1024,
                "ee",
            )],
            settle_deferred_initial_update: false,
        },
        "2026-04-01T00:01:10Z",
    )?;

    let queue = list_pending_downloads(&mut dev.conn)?;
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
