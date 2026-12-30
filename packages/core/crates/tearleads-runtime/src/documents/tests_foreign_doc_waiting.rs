//! Work that waits for a note does not act on a stranger's document, and does not keep the
//! note tied to it. A pass that fails still lets the page learn of its incident.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::attachments::{
    list_attachment_blob_projections, list_pending_attachments,
};
use tearleads_client::repos::documents::get_document_projection;
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_engine::crdt::document_shape::read_document_text;
use tearleads_engine::crdt::{create_document_with_peer_id, import_update_slice};

use super::bound::{
    ARCHIVE_ID, LOCAL_ID, TEXT, ask_for_sync, assert_syncs, bind_note, forget_unsent_text,
    incidents, move_note_to_archive, move_to_archive, private_document, root_and_archive,
    stage_attachment, stranger,
};
use super::listing::{Server, already_exists};
use super::*;
use crate::host_bridge::HostRng;
use crate::queries::tests_query_ops::exec_sql;
use crate::session_state::WasmEngineState;
use crate::sync::tests_live_sync::{USER_ID, start_authed_engine};
use crate::sync::tests_live_sync_fixtures::build_doc_projection_for_container;
use crate::test_host::slice_rev;

/// Ties the note to `doc_id` with an attachment to upload: no text and no other work waits.
fn let_only_the_attachment_wait(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    doc_id: &str,
) {
    seed_local_doc(host, state, LOCAL_ID, TEXT);
    forget_unsent_text(host);
    for table in ["documents", "document_projection"] {
        let sql = format!(r#"UPDATE "{table}" SET document_id = ?1 WHERE local_id = ?2"#);
        let bindings = [doc_id, LOCAL_ID].map(|id| SqlValue::Text(id.to_owned()));
        let bindings = bindings.to_vec();
        let tied = HostStoragePort::new(host).exec(&SqlQuery { sql, bindings });
        assert_eq!(tied.unwrap().rows_affected, 1);
    }
    stage_attachment(host, LOCAL_ID);
    let key = encode_canonical_base64(&[0x5C_u8; 32]);
    let key = json!({ "blobKeyBase64": key, "blobNamespace": "waiting" });
    let _ = call_ok(host, state, "installBlobKey", &key);
    let _ = crate::test_host::sync_request_attachment_proto(host, state, LOCAL_ID, doc_id);
}

/// A server with the user's folders, and with a stranger's document under the note's id.
fn server_of_a_stranger(host: &NativeCallbackHost, actor: &LiveActor, doc_id: &str) -> Server {
    let mut rng = HostRng::new(host);
    let foreign = stranger();
    let ([root, _], folders) = root_and_archive(&mut rng, actor, &foreign);
    let theirs = build_doc_projection_for_container(
        &mut rng, ORG_ID, ROOT_ID, &root, None, doc_id, &foreign,
    );
    Server::new(doc_id, folders, theirs.projection)
}

fn since() -> Value {
    json!("2026-04-07T00:00:00.000Z")
}

#[test]
fn a_waiting_move_frees_its_note_and_leaves_the_strangers_document_alone() {
    let (host, mut state, actor, _) = setup_foreign_collision_engine();
    let doc_id = derive_stable_document_id(LOCAL_ID);
    move_note_to_archive(&host, &mut state, &doc_id, &since());
    let mut server = server_of_a_stranger(&host, &actor, &doc_id);
    server.serve(&host, &mut state);

    let changes = |url: &&String| url.ends_with("/link") || url.ends_with("/unlink");
    assert_eq!(server.urls.iter().find(changes), None, "{:?}", server.urls);
    assert_eq!(server.read_sent(), Vec::<String>::new());
    assert_parked_foreign_doc(&host, LOCAL_ID);
    assert_eq!(incidents(&host).len(), 1);
    let shown = get_document_projection(&mut HostStoragePort::new(&host), LOCAL_ID).unwrap();
    assert_eq!(shown.unwrap().container_id.as_deref(), Some(ARCHIVE_ID));
}

#[test]
fn a_waiting_attachment_frees_its_note_whether_the_strangers_folder_opens_or_not() {
    for opens in [true, false] {
        let (host, mut state, actor, _) = setup_foreign_collision_engine();
        let doc_id = derive_stable_document_id(LOCAL_ID);
        let_only_the_attachment_wait(&host, &mut state, &doc_id);

        let owner = if opens { actor } else { stranger() };
        let (folder, document) = private_document(&host, &owner, &doc_id, &stranger());
        let mut server = Server::new(&doc_id, vec![folder], document);
        let seen = slice_rev(&host, &mut state, "system-monitor");
        server.serve(&host, &mut state);
        assert_parked_foreign_doc(&host, LOCAL_ID);
        assert!(!server.urls.iter().any(|url| url.contains("/blobs")));
        assert_eq!(incidents(&host).len(), 1, "opens: {opens}");
        assert!(slice_rev(&host, &mut state, "system-monitor") > seen);
    }
}

/// Lets an earlier version have sent all that the note holds.
pub(super) fn settle_all(host: &NativeCallbackHost) {
    for sql in [
        r#"UPDATE "document_history_updates" SET update_id = NULL,
           partial_start_version_vector = NULL, partial_end_version_vector = NULL
           WHERE local_id = ?1"#,
        r#"INSERT OR REPLACE INTO "document_attachment_blob_projection"
           (local_id, slot_id, blob_id, storage_key, mime_type, byte_length, content_sha256,
            updated_at)
           SELECT local_id, slot_id, 'blob-of-theirs', storage_key, mime_type, byte_length,
                  content_sha256, created_at
           FROM "document_pending_attachments" WHERE local_id = ?1"#,
        r#"DELETE FROM "document_pending_attachments" WHERE local_id = ?1"#,
    ] {
        exec_sql(host, sql, vec![SqlValue::Text(LOCAL_ID.to_owned())]);
    }
    assert_eq!(waiting_updates(host), Vec::<Vec<u8>>::new());
    assert_eq!(waiting_files(host), (vec![], vec!["blob-1".to_owned()]));
}

/// Lets an earlier version have sent the first part of the note's file.
fn send_half_of_the_file(host: &NativeCallbackHost) {
    let begun = r#"UPDATE "document_pending_attachments"
        SET upload_blob_id = 'blob-of-theirs', upload_content_key = 'key', upload_iv = 'iv',
            upload_content_key_epoch = 1, upload_part_size = 4, upload_plaintext_sha256 = 'sha',
            upload_stage_id = 'stage-of-theirs'
        WHERE local_id = ?1"#;
    exec_sql(host, begun, vec![SqlValue::Text(LOCAL_ID.to_owned())]);
}

/// The updates of the note that wait to be sent.
fn waiting_updates(host: &NativeCallbackHost) -> Vec<Vec<u8>> {
    let mut storage = HostStoragePort::new(host);
    let queued = list_queued_history_updates(&mut storage, "documents", LOCAL_ID).unwrap();
    let updates = queued.iter();
    updates
        .map(|update| decode_canonical_base64(&update.update_data).unwrap())
        .collect()
}

/// The note's files that wait to be sent, and those that the server has.
fn waiting_files(host: &NativeCallbackHost) -> (Vec<String>, Vec<String>) {
    let mut storage = HostStoragePort::new(host);
    let waiting = list_pending_attachments(&mut storage, LOCAL_ID).unwrap();
    let sent = list_attachment_blob_projections(&mut storage, LOCAL_ID).unwrap();
    (
        waiting.into_iter().map(|file| file.storage_key).collect(),
        sent.into_iter().map(|file| file.storage_key).collect(),
    )
}

#[test]
fn a_freed_note_waits_with_all_it_holds_once_also_after_a_restart() {
    for was_sent in [false, true] {
        let (host, mut state, actor, _) = setup_foreign_collision_engine();
        let doc_id = derive_stable_document_id(LOCAL_ID);
        bind_note(&host, &mut state, LOCAL_ID, &doc_id);
        if was_sent {
            settle_all(&host);
        } else {
            send_half_of_the_file(&host);
        }
        let before = (waiting_updates(&host), waiting_files(&host));
        let mut server = server_of_a_stranger(&host, &actor, &doc_id);

        // The app stops in the middle: nothing of it has happened.
        let no_ledger = r#"ALTER TABLE "security_incidents" RENAME TO "no_ledger""#;
        exec_sql(&host, no_ledger, vec![]);
        server.serve(&host, &mut state);
        assert_eq!((waiting_updates(&host), waiting_files(&host)), before);
        let ledger = r#"ALTER TABLE "no_ledger" RENAME TO "security_incidents""#;
        exec_sql(&host, ledger, vec![]);

        // It starts again, frees the note, and does not do so twice. The device has no
        // bytes for the file: the file still waits where the user can see it.
        for _ in 0..2 {
            state = start_authed_engine(&host, &actor, false);
            install_credentials_with_extra_signer(&host, &mut state, &actor, &stranger());
            ask_for_sync(&host, &mut state, LOCAL_ID, &doc_id);
            server.serve(&host, &mut state);
            assert_waits_once(&host, &mut state);
            assert_eq!(server.creates, 0, "the user has not seen it yet");
        }

        // The user moves it. The server still has the stranger's document under its id, so
        // the note is refused, listed again, and not sent once more by itself.
        let _ = move_to_archive(&host, &mut state, &since());
        server.create_status = already_exists();
        for listed_again in [None, Some(ARCHIVE_ID), Some(ROOT_ID)] {
            if let Some(folder) = listed_again {
                let crawl = json!({ "containerId": folder });
                let _ = call_ok(&host, &mut state, "syncRequestCrawl", &crawl);
            }
            server.serve(&host, &mut state);
            assert_eq!(server.creates, 1, "{:?}", server.urls);
            assert_waits_once(&host, &mut state);
        }
        assert_eq!(server.read_sent(), Vec::<String>::new());
    }
}

/// The note is refused, named by one incident, and waits with its text and its file. The
/// list of unsent changes shows it with its refusal.
fn assert_waits_once(host: &NativeCallbackHost, state: &mut WasmEngineState) {
    assert_parked_foreign_doc(host, LOCAL_ID);
    assert_eq!(incidents(host).len(), 1);
    let waiting = waiting_updates(host);
    assert_eq!(waiting.len(), 1);
    assert_eq!(text_on_a_device(9, &[&waiting]), TEXT);
    assert_eq!(waiting_files(host).0, ["blob-1"]);
    let files = list_pending_attachments(&mut HostStoragePort::new(host), LOCAL_ID).unwrap();
    assert_eq!(files[0].upload, None, "the file starts again");
    let unsent = crate::test_host::list_pending_writes_proto(host, state, None);
    let note = unsent
        .items
        .iter()
        .find(|row| row.local_id == LOCAL_ID)
        .unwrap();
    let update = note
        .operations
        .iter()
        .find(|op| op.kind() == tearleads_proto::engine::v1::PendingWriteOperationKind::Update)
        .unwrap();
    assert_eq!(
        update.refusal_code.as_deref(),
        Some("foreign_document_create"),
        "{note:?}"
    );
    let files = note
        .operations
        .iter()
        .filter(|op| {
            op.kind() == tearleads_proto::engine::v1::PendingWriteOperationKind::Attachment
        })
        .count();
    assert_eq!(files, 1, "{unsent:?}");
}

/// The note's text on another device that gets these updates, one after the other.
fn text_on_a_device(number: u64, sent: &[&[Vec<u8>]]) -> String {
    let device = create_document_with_peer_id(number).unwrap();
    for update in sent.iter().copied().flatten() {
        import_update_slice(&device, update).unwrap();
    }
    read_document_text(&device)
}

#[test]
fn another_device_reads_a_freed_note_whole_and_what_was_typed_afterwards() {
    let (host, mut state, actor, _) = setup_foreign_collision_engine();
    let doc_id = derive_stable_document_id(LOCAL_ID);
    bind_note(&host, &mut state, LOCAL_ID, &doc_id);
    let sent_before = waiting_updates(&host);
    settle_all(&host);
    server_of_a_stranger(&host, &actor, &doc_id).serve(&host, &mut state);
    assert_parked_foreign_doc(&host, LOCAL_ID);

    // The note goes on with its history, and so under the writer number that it has.
    state = start_authed_engine(&host, &actor, false);
    let text = format!("Typed afterwards, before {TEXT}");
    let typed = json!({
        "localId": LOCAL_ID, "containerId": ROOT_ID, "organizationId": ORG_ID,
        "documentKind": "note", "title": TEXT, "text": text, "userId": USER_ID,
        "runtimePeerSeed": RUNTIME_SEED,
    });
    let _ = call_ok(&host, &mut state, "saveDocument", &typed);
    let sent = waiting_updates(&host);
    // A device that knows the number from the stranger's document drops nothing as known.
    assert_eq!(text_on_a_device(10, &[&sent_before, &sent]), text);
    assert_eq!(text_on_a_device(9, &[&sent]), text);
}

#[test]
fn a_pass_asked_for_before_a_note_was_freed_sends_nothing_after_its_move() {
    let (host, mut state, actor, _) = setup_foreign_collision_engine();
    let doc_id = derive_stable_document_id(LOCAL_ID);
    bind_note(&host, &mut state, LOCAL_ID, &doc_id);
    let mut server = server_of_a_stranger(&host, &actor, &doc_id);
    server.serve(&host, &mut state);
    assert_parked_foreign_doc(&host, LOCAL_ID);

    // The page still knows the note by the stranger's document.
    let _ = move_to_archive(&host, &mut state, &since());
    ask_for_sync(&host, &mut state, LOCAL_ID, &doc_id);
    server.serve(&host, &mut state);
    assert_eq!(server.read_sent(), Vec::<String>::new());
    assert!(!server.urls.iter().any(|url| url.contains("/blobs")));
    assert_eq!(waiting_updates(&host).len(), 1);
}

#[test]
fn a_freed_note_is_not_shown_in_the_folder_of_the_strangers_document() {
    let (host, mut state, actor, _) = setup_foreign_collision_engine();
    let doc_id = derive_stable_document_id(LOCAL_ID);
    bind_note(&host, &mut state, LOCAL_ID, &doc_id);
    let not_shown = r#"DELETE FROM "document_projection" WHERE local_id = ?1"#;
    exec_sql(&host, not_shown, vec![SqlValue::Text(LOCAL_ID.to_owned())]);
    let mut server = server_of_a_stranger(&host, &actor, &doc_id);
    server.serve(&host, &mut state);
    assert_parked_foreign_doc(&host, LOCAL_ID);
    let shown = get_document_projection(&mut HostStoragePort::new(&host), LOCAL_ID).unwrap();
    assert_eq!(shown.map(|note| note.container_id), None);
}

#[test]
fn a_note_is_not_freed_without_the_incident_that_explains_it() {
    let (host, mut state, actor, _) = setup_foreign_collision_engine();
    let doc_id = derive_stable_document_id(LOCAL_ID);
    bind_note(&host, &mut state, LOCAL_ID, &doc_id);
    let no_ledger = r#"ALTER TABLE "security_incidents" RENAME TO "no_ledger""#;
    exec_sql(&host, no_ledger, vec![]);
    let (folder, document) = private_document(&host, &actor, &doc_id, &stranger());
    let mut server = Server::new(&doc_id, vec![folder], document);
    server.serve(&host, &mut state);
    assert_eq!(server.read_sent(), Vec::<String>::new());
    let note = get_document(&mut HostStoragePort::new(&host), "documents", LOCAL_ID).unwrap();
    assert_eq!(note.unwrap().document_id, Some(doc_id));
}

#[test]
fn a_pass_that_fails_lets_the_page_learn_of_its_incident() {
    let first = derive_stable_document_id(LOCAL_ID);
    for is_create in [false, true] {
        let (host, mut state, actor, _) = setup_foreign_collision_engine();
        bind_note(&host, &mut state, LOCAL_ID, &first);
        let (folder, document) = private_document(&host, &actor, &first, &actor);
        let mut server = Server::new(&first, vec![folder], document);
        server.serve(&host, &mut state);
        assert_syncs(&host, &server, LOCAL_ID);

        // For the next document the server shows another first state of the same folder.
        let local_id = "00000000-0000-4000-8000-0000000000f8";
        let doc_id = derive_stable_document_id(local_id);
        if is_create {
            seed_local_doc(&host, &mut state, local_id, TEXT);
        } else {
            bind_note(&host, &mut state, local_id, &doc_id);
        }
        let (_, document) = private_document(&host, &actor, &doc_id, &actor);
        let mut server = Server::new(&doc_id, server.folders, document);
        server.create_status = already_exists();
        let seen = slice_rev(&host, &mut state, "system-monitor");
        server.serve(&host, &mut state);
        let stored = incidents(&host);
        assert!(!stored.is_empty(), "create: {is_create} {:?}", server.urls);
        assert!(
            stored
                .iter()
                .all(|incident| incident.code == "equivocation")
        );
        let told = slice_rev(&host, &mut state, "system-monitor");
        assert!(told > seen, "create: {is_create} {:?}", server.urls);
    }
}
