use tearleads_client::repos::documents::{DocumentSyncFailure, upsert_document};
use tearleads_client::repos::history::{HistoryUpdateState, list_history_tail_updates};

use super::session_fixture::{EditingDevice, TestResult, file, set_field, set_text};
use crate::crdt::empty_version_vector;
use crate::editing::{
    DOCUMENTS_APP_KIND, DocumentSessionEdit, DocumentSessionWriteAccess, EditingError,
    OpenDocumentSessionOptions,
};
use crate::materializer::ProjectionSliceChanges;

#[test]
fn defer_initial_update_hold_and_read_only_relinked_purged_guards() -> TestResult {
    let mut dev = EditingDevice::new("editing-guards", 19, &["c-1"])?;
    let mut opts = OpenDocumentSessionOptions::new("doc-img", 99, "2026-04-01T00:00:00Z");
    opts.document_kind = "image".to_owned();
    opts.container_id = Some("c-1".to_owned());
    opts.defer_initial_update = true;
    let opened = dev.open(&opts)?;
    assert!(opened.defer_initial_update);
    assert!(opened.queued_update_id.is_none());
    assert!(opened.has_pending_local_writes);
    assert_eq!(opened.pending_base_version, empty_version_vector());
    assert_eq!(dev.queued("doc-img")?, Vec::new());

    // Pre-attach edit stays deferred (settled local tail, nothing queued for sync).
    let pre = dev.save(
        "doc-img",
        &set_field("title", "Vacation Photo"),
        "2026-04-01T00:00:10Z",
    )?;
    assert!(pre.defer_initial_update);
    assert!(pre.queued_update_id.is_none());
    assert_eq!(dev.queued("doc-img")?, Vec::new());
    let tail = list_history_tail_updates(&mut dev.conn, DOCUMENTS_APP_KIND, "doc-img")?;
    assert!(
        tail.iter()
            .all(|u| matches!(u.state, HistoryUpdateState::SettledTail { .. }))
    );

    // Attaching blob with settle_deferred_initial_update lifts the hold and queues ONE update.
    let settled = dev.save(
        "doc-img",
        &DocumentSessionEdit::AddAttachments {
            attachments: vec![file("primary", "photo.jpg", "image/jpeg", 4096, "dd")],
            settle_deferred_initial_update: true,
        },
        "2026-04-01T00:00:20Z",
    )?;
    assert!(!settled.defer_initial_update);
    assert!(settled.queued_update_id.is_some());
    assert_eq!(settled.pending_base_version, settled.version_vector);
    assert_eq!(dev.queued("doc-img")?.len(), 1);

    // Relinked-elsewhere transition makes open session read-only immediately.
    assert!(dev.mgr.mark_relinked_elsewhere("doc-img"));
    let err = dev.save("doc-img", &set_text("blocked"), "2026-04-01T00:00:30Z");
    assert!(matches!(err, Err(EditingError::RelinkedElsewhere(_))));
    let snap = dev
        .mgr
        .get("doc-img")
        .ok_or("missing session")?
        .snapshot(None, ProjectionSliceChanges::default());
    assert_eq!(
        snap.write_access,
        DocumentSessionWriteAccess::RelinkedElsewhere
    );
    assert!(!snap.can_write());
    assert!(snap.relinked_elsewhere());
    Ok(())
}

#[test]
fn a_document_that_is_read_only_or_purged_takes_no_edits() -> TestResult {
    let mut dev = EditingDevice::new("editing-refused", 23, &[])?;
    // Read-only effective access refuses edits.
    let mut ro_opts = OpenDocumentSessionOptions::new("doc-ro", 101, "2026-04-01T00:00:00Z");
    ro_opts.effective_access_level = "read".to_owned();
    let ro_snap = dev.open(&ro_opts)?;
    assert_eq!(ro_snap.write_access, DocumentSessionWriteAccess::ReadOnly);
    let ro_err = dev.save("doc-ro", &set_text("denied"), "2026-04-01T00:00:40Z");
    assert!(matches!(ro_err, Err(EditingError::ReadOnlyAccess(_))));

    // RemotelyPurged refuses edits when opened from storage.
    let mut purged_rec = dev.record("doc-ro")?;
    purged_rec.local_id = "doc-purged".to_owned();
    purged_rec.effective_access_level = "admin".to_owned();
    purged_rec.sync_failure = DocumentSyncFailure::RemotelyPurged {
        attempted_at: "2026-04-01T00:00:45Z".to_owned(),
        message: "purged by admin".to_owned(),
    };
    let _ = upsert_document(&mut dev.conn, &purged_rec)?;
    let purged_snap = dev.open(&OpenDocumentSessionOptions::new(
        "doc-purged",
        102,
        "2026-04-01T00:00:50Z",
    ))?;
    assert_eq!(
        purged_snap.write_access,
        DocumentSessionWriteAccess::RemotelyPurged
    );
    let purged_err = dev.save("doc-purged", &set_text("denied"), "2026-04-01T00:00:55Z");
    assert!(matches!(purged_err, Err(EditingError::RemotelyPurged(_))));
    Ok(())
}
