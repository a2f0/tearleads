//! Release of documents that an import held back and never sent.

use tearleads_client::repos::documents::{get_document, list_held_births, upsert_document};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, PartialVersionRange, SettledTailOrigin,
    append_history_updates, list_queued_history_updates, settle_queued_history_update,
};
use tearleads_sqlite::NativeSqliteConnection;

use crate::crdt::document_shape::{
    DocumentAttachment, list_document_attachments, read_document_text, set_document_text,
};
use crate::crdt::{
    create_document_with_peer_id, decode_base64, empty_version_vector, encode_base64,
    encode_version_vector, export_updates_since, import_updates,
};
use crate::editing::{
    DOCUMENTS_APP_KIND, DocumentSessionCommitMode, DocumentSessionEdit, DocumentSessionManager,
    OpenDocumentSessionOptions, release_held_birth,
};
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

type TestResult = Result<(), Box<dyn std::error::Error>>;

const LOCAL_ID: &str = "doc-import";
const IMPORTED_AT: &str = "2026-04-01T00:00:00Z";
const TYPED_AT: &str = "2026-04-01T00:01:00Z";

fn import_options(local_id: &str) -> OpenDocumentSessionOptions {
    let mut opts = OpenDocumentSessionOptions::new(local_id, 7, IMPORTED_AT);
    opts.document_kind = "file".to_owned();
    opts.create_if_missing = true;
    opts.defer_initial_update = true;
    opts.initial_text = Some("report".to_owned());
    opts
}

fn type_text(
    mgr: &mut DocumentSessionManager,
    conn: &mut NativeSqliteConnection,
    rng: &mut TestRng,
    text: &str,
) -> TestResult {
    let _ = mgr.apply_edit(
        conn,
        rng,
        LOCAL_ID,
        &DocumentSessionEdit::SetText {
            text: text.to_owned(),
        },
        DocumentSessionCommitMode::Immediate,
        TYPED_AT,
    )?;
    Ok(())
}

fn queued_count(conn: &mut NativeSqliteConnection) -> Result<usize, Box<dyn std::error::Error>> {
    Ok(list_queued_history_updates(conn, DOCUMENTS_APP_KIND, LOCAL_ID)?.len())
}

/// The second queued update carries only what the first one lacks.
fn assert_second_update_follows_the_first(conn: &mut NativeSqliteConnection) -> TestResult {
    let mut ranges: Vec<PartialVersionRange> = Vec::new();
    for update in list_queued_history_updates(conn, DOCUMENTS_APP_KIND, LOCAL_ID)? {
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
    let dir = TempTestDir::new("held-birth-release");
    let mut conn = open_chacha_db(&dir, "held.db", 0x21);
    let mut rng = TestRng(3);
    let mut mgr = DocumentSessionManager::new();
    let _ = mgr.open_session(&mut conn, &mut rng, &import_options(LOCAL_ID))?;
    // The app closes, and the hold survives in what was stored.
    let mut mgr = {
        drop(mgr);
        DocumentSessionManager::new()
    };
    let _ = mgr.open_session(&mut conn, &mut rng, &import_options(LOCAL_ID))?;
    type_text(&mut mgr, &mut conn, &mut rng, "report, with a remark")?;
    assert_eq!(queued_count(&mut conn)?, 0, "the text is held back as well");
    let held = list_held_births(&mut conn, DOCUMENTS_APP_KIND, &empty_version_vector())?;
    assert_eq!(held.len(), 1);
    assert_eq!(held[0].held_since, IMPORTED_AT, "typing does not renew it");

    assert!(release_held_birth(
        &mut conn,
        &mut rng,
        DOCUMENTS_APP_KIND,
        LOCAL_ID
    )?);

    let queued = list_queued_history_updates(&mut conn, DOCUMENTS_APP_KIND, LOCAL_ID)?;
    assert_eq!(queued.len(), 1, "one update carries all of it");
    let received = create_document_with_peer_id(99)?;
    let sent = decode_base64(&queued[0].update_data)?;
    import_updates(&received, &[sent.as_slice()])?;
    assert_eq!(read_document_text(&received), "report, with a remark");
    let record = get_document(&mut conn, DOCUMENTS_APP_KIND, LOCAL_ID)?.ok_or("missing")?;
    assert_eq!(record.updated_at, TYPED_AT, "releasing it is not an edit");
    assert_eq!(
        record.pending_base_version.as_deref(),
        Some(record.snapshot_end_version.as_str())
    );

    assert!(!release_held_birth(
        &mut conn,
        &mut rng,
        DOCUMENTS_APP_KIND,
        LOCAL_ID
    )?);
    assert_eq!(queued_count(&mut conn)?, 1);
    assert_eq!(mgr.sync_refresh_all(&mut conn).len(), 0);
    let (unsaved, queued_up_to, current) =
        mgr.get(LOCAL_ID).ok_or("closed")?.persistence_fingerprint();
    assert!(!unsaved);
    assert_eq!(queued_up_to, current, "the open session knows of it");
    type_text(&mut mgr, &mut conn, &mut rng, "another remark")?;
    assert_second_update_follows_the_first(&mut conn)
}

/// Another device changes the released document before this open session hears
/// of either. The session's next update must not carry that change: the server
/// has it, and refuses it from anybody but its writer.
#[test]
fn an_edit_after_the_release_does_not_send_what_another_device_wrote() -> TestResult {
    let dir = TempTestDir::new("held-birth-remote-edit");
    let mut conn = open_chacha_db(&dir, "remote.db", 0x26);
    let mut rng = TestRng(15);
    let mut mgr = DocumentSessionManager::new();
    let _ = mgr.open_session(&mut conn, &mut rng, &import_options(LOCAL_ID))?;
    assert!(release_held_birth(
        &mut conn,
        &mut rng,
        DOCUMENTS_APP_KIND,
        LOCAL_ID
    )?);
    let birth = list_queued_history_updates(&mut conn, DOCUMENTS_APP_KIND, LOCAL_ID)?.remove(0);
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
        &mut conn,
        DOCUMENTS_APP_KIND,
        LOCAL_ID,
        update_id
    )?);
    append_history_updates(
        &mut conn,
        &[DocumentHistoryUpdate {
            id: "remote:change".to_owned(),
            app_kind: DOCUMENTS_APP_KIND.to_owned(),
            local_id: LOCAL_ID.to_owned(),
            update_data: encode_base64(&change),
            created_at: TYPED_AT.to_owned(),
            state: HistoryUpdateState::SettledTail {
                origin: SettledTailOrigin::Remote,
                rekey_count: 0,
            },
        }],
    )?;
    // As a pull stores it: what this device queued last stays as it was.
    let mut record = get_document(&mut conn, DOCUMENTS_APP_KIND, LOCAL_ID)?.ok_or("missing")?;
    record.document_id = Some("document-1".to_owned());
    record.committed_version = Some(after.clone());
    record.snapshot_end_version.clone_from(&after);
    assert!(upsert_document(&mut conn, &record)?);

    assert_eq!(mgr.sync_refresh_all(&mut conn).len(), 0);
    type_text(&mut mgr, &mut conn, &mut rng, "report, read and signed")?;

    let queued = list_queued_history_updates(&mut conn, DOCUMENTS_APP_KIND, LOCAL_ID)?;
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
    let dir = TempTestDir::new("held-birth-slow-import");
    let mut conn = open_chacha_db(&dir, "slow.db", 0x22);
    let mut rng = TestRng(5);
    let mut mgr = DocumentSessionManager::new();
    let _ = mgr.open_session(&mut conn, &mut rng, &import_options(LOCAL_ID))?;

    assert!(release_held_birth(
        &mut conn,
        &mut rng,
        DOCUMENTS_APP_KIND,
        LOCAL_ID
    )?);
    let attached = mgr.apply_edit(
        &mut conn,
        &mut rng,
        LOCAL_ID,
        &DocumentSessionEdit::AddAttachments {
            attachments: vec![DocumentAttachment {
                slot_id: "slot-1".to_owned(),
                name: "report.pdf".to_owned(),
                mime_type: Some("application/pdf".to_owned()),
                byte_length: 31,
                content_sha256: "ab".repeat(32),
            }],
            settle_deferred_initial_update: true,
        },
        DocumentSessionCommitMode::Immediate,
        TYPED_AT,
    )?;

    assert!(attached.queued_update_id.is_some());
    assert_second_update_follows_the_first(&mut conn)?;
    let live = list_document_attachments(mgr.get(LOCAL_ID).ok_or("closed")?.doc());
    assert_eq!(live.len(), 1);
    Ok(())
}

#[test]
fn a_document_that_holds_nothing_back_is_left_alone() -> TestResult {
    let dir = TempTestDir::new("held-birth-none");
    let mut conn = open_chacha_db(&dir, "none.db", 0x23);
    let mut rng = TestRng(9);
    let mut mgr = DocumentSessionManager::new();
    let mut note = import_options(LOCAL_ID);
    note.document_kind = "note".to_owned();
    note.defer_initial_update = false;
    let _ = mgr.open_session(&mut conn, &mut rng, &note)?;
    assert_eq!(queued_count(&mut conn)?, 1);

    for local_id in [LOCAL_ID, "doc-unknown"] {
        assert!(!release_held_birth(
            &mut conn,
            &mut rng,
            DOCUMENTS_APP_KIND,
            local_id
        )?);
    }
    assert_eq!(queued_count(&mut conn)?, 1);
    assert_eq!(
        list_held_births(&mut conn, DOCUMENTS_APP_KIND, &empty_version_vector())?.len(),
        0
    );
    Ok(())
}

#[test]
fn the_own_contact_keeps_waiting_for_the_sign_in() -> TestResult {
    let dir = TempTestDir::new("held-birth-own-contact");
    let mut conn = open_chacha_db(&dir, "contact.db", 0x24);
    let mut rng = TestRng(11);
    let mut mgr = DocumentSessionManager::new();
    let mut contact = import_options("self_contact_v1_fingerprint");
    contact.document_kind = "contact".to_owned();
    contact.initial_text = None;
    let _ = mgr.open_session(&mut conn, &mut rng, &contact)?;
    let _ = mgr.open_session(&mut conn, &mut rng, &import_options(LOCAL_ID))?;

    let held = list_held_births(&mut conn, DOCUMENTS_APP_KIND, &empty_version_vector())?;

    let ids: Vec<&str> = held.iter().map(|birth| birth.local_id.as_str()).collect();
    assert_eq!(ids, [LOCAL_ID]);
    Ok(())
}

#[test]
fn a_document_that_the_server_has_is_not_held_back() -> TestResult {
    let dir = TempTestDir::new("held-birth-sent");
    let mut conn = open_chacha_db(&dir, "sent.db", 0x25);
    let mut mgr = DocumentSessionManager::new();
    let _ = mgr.open_session(&mut conn, &mut TestRng(13), &import_options(LOCAL_ID))?;
    let nothing_sent = empty_version_vector();
    assert_eq!(
        list_held_births(&mut conn, DOCUMENTS_APP_KIND, &nothing_sent)?.len(),
        1
    );

    let mut record = get_document(&mut conn, DOCUMENTS_APP_KIND, LOCAL_ID)?.ok_or("missing")?;
    record.document_id = Some("document-1".to_owned());
    assert!(upsert_document(&mut conn, &record)?);

    assert_eq!(
        list_held_births(&mut conn, DOCUMENTS_APP_KIND, &nothing_sent)?.len(),
        0
    );
    Ok(())
}
