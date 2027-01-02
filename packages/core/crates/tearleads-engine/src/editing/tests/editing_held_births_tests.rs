//! Release of documents that an import held back and never sent.

use tearleads_client::repos::documents::{HeldBirth, list_held_births, upsert_document};
use tearleads_client::repos::history::{
    HistoryUpdateState, PartialVersionRange, append_history_updates, settle_queued_history_update,
};

use super::session_fixture::{
    CREATED_AT, EditingDevice, TestResult, file, pulled_update, set_text,
};
use crate::crdt::document_shape::{
    list_document_attachments, read_document_text, set_document_text,
};
use crate::crdt::{
    create_document_with_peer_id, decode_base64, empty_version_vector, encode_version_vector,
    export_updates_since, import_updates,
};
use crate::editing::{
    DOCUMENTS_APP_KIND, DocumentSessionEdit, DocumentSessionManager, OpenDocumentSessionOptions,
    release_held_birth,
};

const LOCAL_ID: &str = "doc-import";
const TYPED_AT: &str = "2026-04-01T00:01:00Z";

fn import_options(local_id: &str) -> OpenDocumentSessionOptions {
    let mut opts = OpenDocumentSessionOptions::new(local_id, 7, CREATED_AT);
    opts.document_kind = "file".to_owned();
    opts.defer_initial_update = true;
    opts.initial_text = Some("report".to_owned());
    opts
}

/// An import that has stored its document and waits for its file.
fn start_import(name: &str, seed: u8) -> TestResult<EditingDevice> {
    let mut dev = EditingDevice::new(name, seed, &[])?;
    let _ = dev.open(&import_options(LOCAL_ID))?;
    Ok(dev)
}

fn release(dev: &mut EditingDevice, local_id: &str) -> TestResult<bool> {
    let released = release_held_birth(&mut dev.conn, &mut dev.rng, DOCUMENTS_APP_KIND, local_id)?;
    Ok(released)
}

/// The documents that are held back, of an account that has sent nothing.
fn held_births(dev: &mut EditingDevice) -> TestResult<Vec<HeldBirth>> {
    let held = list_held_births(&mut dev.conn, DOCUMENTS_APP_KIND, &empty_version_vector())?;
    Ok(held)
}

/// The second queued update carries only what the first one lacks.
fn assert_second_update_follows_the_first(dev: &mut EditingDevice) -> TestResult {
    let mut ranges: Vec<PartialVersionRange> = Vec::new();
    for update in dev.queued(LOCAL_ID)? {
        let HistoryUpdateState::QueuedLocal { partial, .. } = update.state else {
            return Err("not a queued edit".into());
        };
        ranges.push(partial.ok_or("no range")?);
    }
    let [birth, later] = ranges.as_slice() else {
        return Err(format!("{} updates are queued", ranges.len()).into());
    };
    assert_eq!(birth.start_version_vector, empty_version_vector());
    assert_eq!(later.start_version_vector, birth.end_version_vector);
    Ok(())
}

#[test]
fn an_abandoned_import_is_queued_with_the_text_typed_since() -> TestResult {
    let mut dev = start_import("held-birth-release", 3)?;
    // The app closes, and the hold survives in what was stored.
    dev.mgr = DocumentSessionManager::new();
    let _ = dev.open(&import_options(LOCAL_ID))?;
    let _ = dev.save(LOCAL_ID, &set_text("report, with a remark"), TYPED_AT)?;
    assert_eq!(
        dev.queued(LOCAL_ID)?.len(),
        0,
        "the text is held back as well"
    );
    let held = held_births(&mut dev)?;
    assert_eq!(held.len(), 1);
    assert_eq!(held[0].held_since, CREATED_AT, "typing does not renew it");

    assert!(release(&mut dev, LOCAL_ID)?);

    let queued = dev.queued(LOCAL_ID)?;
    assert_eq!(queued.len(), 1, "one update carries all of it");
    let received = create_document_with_peer_id(99)?;
    let sent = decode_base64(&queued[0].update_data)?;
    import_updates(&received, &[sent.as_slice()])?;
    assert_eq!(read_document_text(&received), "report, with a remark");
    let record = dev.record(LOCAL_ID)?;
    assert_eq!(record.updated_at, TYPED_AT, "releasing it is not an edit");
    assert_eq!(
        record.pending_base_version.as_deref(),
        Some(record.snapshot_end_version.as_str())
    );

    assert!(!release(&mut dev, LOCAL_ID)?);
    assert_eq!(dev.queued(LOCAL_ID)?.len(), 1);
    assert_eq!(dev.mgr.sync_refresh_all(&mut dev.conn).len(), 0);
    let (unsaved, queued_up_to, current) = dev
        .mgr
        .get(LOCAL_ID)
        .ok_or("closed")?
        .persistence_fingerprint();
    assert!(!unsaved);
    assert_eq!(queued_up_to, current, "the open session knows of it");
    let _ = dev.save(LOCAL_ID, &set_text("another remark"), TYPED_AT)?;
    assert_second_update_follows_the_first(&mut dev)
}

/// Another device changes the released document before this open session hears
/// of either. The session's next update must not carry that change: the server
/// has it, and refuses it from anybody but its writer.
#[test]
fn an_edit_after_the_release_does_not_send_what_another_device_wrote() -> TestResult {
    let mut dev = start_import("held-birth-remote-edit", 15)?;
    assert!(release(&mut dev, LOCAL_ID)?);
    let birth = dev.queued(LOCAL_ID)?.remove(0);
    let HistoryUpdateState::QueuedLocal { ref update_id, .. } = birth.state else {
        return Err("not a queued edit".into());
    };
    let elsewhere = create_document_with_peer_id(222)?;
    let sent = decode_base64(&birth.update_data)?;
    import_updates(&elsewhere, &[sent.as_slice()])?;
    let before = encode_version_vector(&elsewhere);
    set_document_text(&elsewhere, "report, read")?;
    let change = export_updates_since(&elsewhere, Some(&before))?;
    let after = encode_version_vector(&elsewhere);
    assert!(settle_queued_history_update(
        &mut dev.conn,
        DOCUMENTS_APP_KIND,
        LOCAL_ID,
        update_id
    )?);
    append_history_updates(
        &mut dev.conn,
        &[pulled_update(
            DOCUMENTS_APP_KIND,
            LOCAL_ID,
            "remote:change",
            &change,
            TYPED_AT,
        )],
    )?;
    // As a pull stores it: what this device queued last stays as it was.
    let mut record = dev.record(LOCAL_ID)?;
    record.document_id = Some("document-1".to_owned());
    record.committed_version = Some(after.clone());
    record.snapshot_end_version.clone_from(&after);
    assert!(upsert_document(&mut dev.conn, &record)?);

    assert_eq!(dev.mgr.sync_refresh_all(&mut dev.conn).len(), 0);
    let _ = dev.save(LOCAL_ID, &set_text("report, read and signed"), TYPED_AT)?;

    let queued = dev.queued(LOCAL_ID)?;
    assert_eq!(queued.len(), 1);
    let HistoryUpdateState::QueuedLocal {
        partial: Some(ref range),
        ..
    } = queued[0].state
    else {
        return Err("not a queued edit with a range".into());
    };
    assert_eq!(range.start_version_vector, after);
    Ok(())
}

#[test]
fn an_import_that_is_still_running_attaches_its_file_after_the_release() -> TestResult {
    let mut dev = start_import("held-birth-slow-import", 5)?;

    assert!(release(&mut dev, LOCAL_ID)?);
    let attached = dev.save(
        LOCAL_ID,
        &DocumentSessionEdit::AddAttachments {
            attachments: vec![file("slot-1", "report.pdf", "application/pdf", 31, "ab")],
            settle_deferred_initial_update: true,
        },
        TYPED_AT,
    )?;

    assert!(attached.queued_update_id.is_some());
    assert_second_update_follows_the_first(&mut dev)?;
    let live = list_document_attachments(dev.mgr.get(LOCAL_ID).ok_or("closed")?.doc());
    assert_eq!(live.len(), 1);
    Ok(())
}

#[test]
fn a_document_that_holds_nothing_back_is_left_alone() -> TestResult {
    let mut dev = EditingDevice::new("held-birth-none", 9, &[])?;
    let mut note = import_options(LOCAL_ID);
    note.document_kind = "note".to_owned();
    note.defer_initial_update = false;
    let _ = dev.open(&note)?;
    assert_eq!(dev.queued(LOCAL_ID)?.len(), 1);

    for local_id in [LOCAL_ID, "doc-unknown"] {
        assert!(!release(&mut dev, local_id)?);
    }
    assert_eq!(dev.queued(LOCAL_ID)?.len(), 1);
    assert_eq!(held_births(&mut dev)?.len(), 0);
    Ok(())
}

#[test]
fn the_own_contact_keeps_waiting_for_the_sign_in() -> TestResult {
    let mut dev = EditingDevice::new("held-birth-own-contact", 11, &[])?;
    let mut contact = import_options("self_contact_v1_fingerprint");
    contact.document_kind = "contact".to_owned();
    contact.initial_text = None;
    let _ = dev.open(&contact)?;
    let _ = dev.open(&import_options(LOCAL_ID))?;

    let held = held_births(&mut dev)?;

    let ids: Vec<&str> = held.iter().map(|birth| birth.local_id.as_str()).collect();
    assert_eq!(ids, [LOCAL_ID]);
    Ok(())
}

#[test]
fn a_document_that_the_server_has_is_not_held_back() -> TestResult {
    let mut dev = start_import("held-birth-sent", 13)?;
    assert_eq!(held_births(&mut dev)?.len(), 1);

    let mut record = dev.record(LOCAL_ID)?;
    record.document_id = Some("document-1".to_owned());
    assert!(upsert_document(&mut dev.conn, &record)?);

    assert_eq!(held_births(&mut dev)?.len(), 0);
    Ok(())
}
