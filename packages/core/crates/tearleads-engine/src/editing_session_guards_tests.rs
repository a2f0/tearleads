use tearleads_client::repos::containers::{ContainerRecord, upsert_container};
use tearleads_client::repos::documents::{
    DocumentRecord, DocumentSyncFailure, get_document, upsert_document,
};
use tearleads_client::repos::history::{
    HistoryUpdateState, list_history_tail_updates, list_queued_history_updates,
};

use crate::crdt::document_shape::DocumentAttachment;
use crate::crdt::empty_version_vector;
use crate::editing::{
    DOCUMENTS_APP_KIND, DocumentSessionCommitMode, DocumentSessionEdit, DocumentSessionManager,
    DocumentSessionWriteAccess, EditingError, OpenDocumentSessionOptions,
};
use crate::materializer::ProjectionSliceChanges;
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

fn seed_container(
    conn: &mut tearleads_sqlite::NativeSqliteConnection,
    id: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    upsert_container(
        conn,
        &ContainerRecord {
            id: id.to_owned(),
            organization_id: "org-1".to_owned(),
            parent_id: None,
            metadata_document_id: None,
            system_slot: None,
            display_name: Some("Workspace".to_owned()),
            icon: None,
            effective_access_level: "admin".to_owned(),
            root_lane_member: true,
            local_created_at: "2026-04-01T00:00:00Z".to_owned(),
            local_updated_at: "2026-04-01T00:00:00Z".to_owned(),
            server_created_at: None,
            server_updated_at: None,
        },
    )?;
    Ok(())
}

#[test]
fn defer_initial_update_hold_and_read_only_relinked_purged_guards()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = TempTestDir::new("editing-guards");
    let mut conn = open_chacha_db(&dir, "guards.db", 0x14);
    let mut rng = TestRng(19);
    seed_container(&mut conn, "c-1")?;

    let mut mgr = DocumentSessionManager::new();
    let mut opts = OpenDocumentSessionOptions::new("doc-img", 99, "2026-04-01T00:00:00Z");
    opts.document_kind = "image".to_owned();
    opts.container_id = Some("c-1".to_owned());
    opts.create_if_missing = true;
    opts.defer_initial_update = true;
    let opened = mgr.open_session(&mut conn, &mut rng, &opts)?;
    assert!(opened.defer_initial_update);
    assert!(opened.queued_update_id.is_none());
    assert!(opened.has_pending_local_writes);
    assert_eq!(opened.pending_base_version, empty_version_vector());
    assert_eq!(
        list_queued_history_updates(&mut conn, DOCUMENTS_APP_KIND, "doc-img")?,
        Vec::new()
    );

    // Pre-attach edit stays deferred (settled local tail, nothing queued for sync).
    let pre = mgr.apply_edit(
        &mut conn,
        &mut rng,
        "doc-img",
        &DocumentSessionEdit::SetField {
            key: "title".to_owned(),
            value: Some("Vacation Photo".to_owned()),
        },
        DocumentSessionCommitMode::Immediate,
        "2026-04-01T00:00:10Z",
    )?;
    assert!(pre.defer_initial_update);
    assert!(pre.queued_update_id.is_none());
    assert_eq!(
        list_queued_history_updates(&mut conn, DOCUMENTS_APP_KIND, "doc-img")?,
        Vec::new()
    );
    let tail = list_history_tail_updates(&mut conn, DOCUMENTS_APP_KIND, "doc-img")?;
    assert!(
        tail.iter()
            .all(|u| matches!(u.state, HistoryUpdateState::SettledTail { .. }))
    );

    // Attaching blob with settle_deferred_initial_update lifts the hold and queues ONE update.
    let settled = mgr.apply_edit(
        &mut conn,
        &mut rng,
        "doc-img",
        &DocumentSessionEdit::AddAttachments {
            attachments: vec![DocumentAttachment {
                slot_id: "primary".to_owned(),
                name: "photo.jpg".to_owned(),
                mime_type: Some("image/jpeg".to_owned()),
                byte_length: 4096,
                content_sha256: "dd".repeat(32),
            }],
            settle_deferred_initial_update: true,
        },
        DocumentSessionCommitMode::Immediate,
        "2026-04-01T00:00:20Z",
    )?;
    assert!(!settled.defer_initial_update);
    assert!(settled.queued_update_id.is_some());
    assert_eq!(settled.pending_base_version, settled.version_vector);
    assert_eq!(
        list_queued_history_updates(&mut conn, DOCUMENTS_APP_KIND, "doc-img")?.len(),
        1
    );

    // Relinked-elsewhere transition makes open session read-only immediately.
    assert!(mgr.mark_relinked_elsewhere("doc-img"));
    let err = mgr.apply_edit(
        &mut conn,
        &mut rng,
        "doc-img",
        &DocumentSessionEdit::SetText {
            text: "blocked".to_owned(),
        },
        DocumentSessionCommitMode::Immediate,
        "2026-04-01T00:00:30Z",
    );
    assert!(matches!(err, Err(EditingError::RelinkedElsewhere(_))));
    let snap = mgr
        .get("doc-img")
        .ok_or("missing session")?
        .snapshot(None, ProjectionSliceChanges::default());
    assert_eq!(
        snap.write_access,
        DocumentSessionWriteAccess::RelinkedElsewhere
    );
    assert!(!snap.can_write());
    assert!(snap.relinked_elsewhere());
    verify_read_only_and_purged_guards(&mut conn, &mut rng, &mut mgr)
}

fn verify_read_only_and_purged_guards(
    conn: &mut tearleads_sqlite::NativeSqliteConnection,
    rng: &mut TestRng,
    mgr: &mut DocumentSessionManager,
) -> Result<(), Box<dyn std::error::Error>> {
    // Read-only effective access refuses edits.
    let mut ro_opts = OpenDocumentSessionOptions::new("doc-ro", 101, "2026-04-01T00:00:00Z");
    ro_opts.effective_access_level = "read".to_owned();
    ro_opts.create_if_missing = true;
    let ro_snap = mgr.open_session(conn, rng, &ro_opts)?;
    assert_eq!(ro_snap.write_access, DocumentSessionWriteAccess::ReadOnly);
    let ro_err = mgr.apply_edit(
        conn,
        rng,
        "doc-ro",
        &DocumentSessionEdit::SetText {
            text: "denied".to_owned(),
        },
        DocumentSessionCommitMode::Immediate,
        "2026-04-01T00:00:40Z",
    );
    assert!(matches!(ro_err, Err(EditingError::ReadOnlyAccess(_))));

    // RemotelyPurged refuses edits when opened from storage.
    let mut purged_rec: DocumentRecord =
        get_document(conn, DOCUMENTS_APP_KIND, "doc-ro")?.ok_or("missing doc-ro")?;
    purged_rec.local_id = "doc-purged".to_owned();
    purged_rec.effective_access_level = "admin".to_owned();
    purged_rec.sync_failure = DocumentSyncFailure::RemotelyPurged {
        attempted_at: "2026-04-01T00:00:45Z".to_owned(),
        message: "purged by admin".to_owned(),
    };
    let _ = upsert_document(conn, &purged_rec)?;
    let purged_snap = mgr.open_session(
        conn,
        rng,
        &OpenDocumentSessionOptions::new("doc-purged", 102, "2026-04-01T00:00:50Z"),
    )?;
    assert_eq!(
        purged_snap.write_access,
        DocumentSessionWriteAccess::RemotelyPurged
    );
    let purged_err = mgr.apply_edit(
        conn,
        rng,
        "doc-purged",
        &DocumentSessionEdit::SetText {
            text: "denied".to_owned(),
        },
        DocumentSessionCommitMode::Immediate,
        "2026-04-01T00:00:55Z",
    );
    assert!(matches!(purged_err, Err(EditingError::RemotelyPurged(_))));
    Ok(())
}
