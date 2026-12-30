//! A note made here syncs only as the document that its own user created. Where that
//! document is now, and who moved it there, do not matter.

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::attachments::{PendingAttachmentRecord, upsert_pending_attachment};
use tearleads_client::repos::documents::{get_document_projection, list_document_container_links};
use tearleads_client::repos::incidents::{SecurityIncidentRecord, list_security_incidents};
use tearleads_client::repos::intent_ops::get_local_intent;
use tearleads_client::repos::intents::LocalIntentLane;
use tearleads_client::repos::watermarks::{
    DocumentLaneRevalidation, FULL_RESCAN_REVALIDATION_PREFIX, list_owed_document_lane_containers,
    request_document_lane_revalidations,
};

use super::listing::{Server, already_exists};
use super::*;
use crate::containers::tests_remote_purge_fixtures::build_moved_doc_projection;
use crate::documents::tests_child_projection_fixtures::{
    build_container_fixture_impl, projection_batch,
};
use crate::host_bridge::HostRng;
use crate::session_state::WasmEngineState;
use crate::sync::tests_live_sync::USER_ID;
use crate::sync::tests_live_sync_fixtures::{ContainerFixture, build_doc_projection_for_container};

pub(super) const LOCAL_ID: &str = "00000000-0000-4000-8000-0000000000f5";
pub(super) const ARCHIVE_ID: &str = "20000000-0000-4000-8000-0000000000cc";
pub(super) const TEXT: &str = "a private note";

/// The hash of the attachment of these tests.
fn sha() -> String {
    "a".repeat(64)
}

/// Saves the note `local_id` as one that the device holds for the document `doc_id`.
pub(super) fn bind_note(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    local_id: &str,
    doc_id: &str,
) {
    let _ = call_ok(
        host,
        state,
        "saveDocument",
        &json!({
            "localId": local_id, "documentId": doc_id, "containerId": ROOT_ID,
            "organizationId": ORG_ID, "documentKind": "note", "title": TEXT, "text": TEXT,
            "userId": USER_ID, "runtimePeerSeed": RUNTIME_SEED,
            "attachments": [{
                "slotId": "slot-1", "name": "scan.pdf", "mimeType": "application/pdf",
                "byteLength": 4, "contentSha256": sha(),
            }],
        }),
    );
    stage_attachment(host, local_id);
    ask_for_sync(host, state, local_id, doc_id);
}

/// Asks for the note and its attachments as the document `doc_id`.
pub(super) fn ask_for_sync(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    local_id: &str,
    doc_id: &str,
) {
    for method in ["syncRequestDocumentSync", "syncRequestAttachmentSync"] {
        let request = json!({ "localId": local_id, "documentId": doc_id });
        let _ = call_ok(host, state, method, &request);
    }
}

/// Lets an attachment of the note wait for its upload.
pub(super) fn stage_attachment(host: &NativeCallbackHost, local_id: &str) {
    upsert_pending_attachment(
        &mut HostStoragePort::new(host),
        &PendingAttachmentRecord {
            local_id: local_id.to_owned(),
            slot_id: "slot-1".to_owned(),
            name: "scan.pdf".to_owned(),
            mime_type: Some("application/pdf".to_owned()),
            storage_key: "blob-1".to_owned(),
            byte_length: 4,
            content_sha256: sha(),
            created_at: "2026-04-07T00:00:00.000Z".to_owned(),
            requeued: false,
            upload: None,
        },
    )
    .unwrap();
}

/// Leaves nothing of the note's text to send.
pub(super) fn forget_unsent_text(host: &NativeCallbackHost) {
    HostStoragePort::new(host)
        .exec(&SqlQuery {
            sql: r#"DELETE FROM "document_history_updates" WHERE local_id = ?1"#.to_owned(),
            bindings: vec![SqlValue::Text(LOCAL_ID.to_owned())],
        })
        .unwrap();
}

pub(super) fn incidents(host: &NativeCallbackHost) -> Vec<SecurityIncidentRecord> {
    list_security_incidents(&mut HostStoragePort::new(host), 10).unwrap()
}

pub(super) fn assert_syncs(host: &NativeCallbackHost, server: &Server, local_id: &str) {
    let sent = server.read_sent();
    assert!(
        sent.iter().any(|update| update.contains(TEXT)),
        "{sent:?} {:?}",
        server.urls
    );
    assert_eq!(incidents(host), Vec::new());
    assert_adopted(host, local_id, &server.doc_id);
}

/// The folder of `owner`, and the document that `creator` created in it, as the server
/// answers for them. Both show the same signed state of the folder.
pub(super) fn private_document(
    host: &NativeCallbackHost,
    owner: &LiveActor,
    doc_id: &str,
    creator: &LiveActor,
) -> ((String, Value), Value) {
    let mut rng = HostRng::new(host);
    let is_another_user = creator.author.signer_user_id != owner.author.signer_user_id;
    let reader = is_another_user.then_some(creator);
    let root = build_container_fixture_impl(&mut rng, ORG_ID, ROOT_ID, None, None, owner, reader);
    let document =
        build_doc_projection_for_container(&mut rng, ORG_ID, ROOT_ID, &root, None, doc_id, creator);
    let folder = projection_batch(ORG_ID, &[&root]);
    ((ROOT_ID.to_owned(), folder), document.projection)
}

/// The user's root folder and the archive in it, which `reader` can read too, and how the
/// server answers for them.
pub(super) fn root_and_archive(
    rng: &mut HostRng<'_, NativeCallbackHost>,
    owner: &LiveActor,
    reader: &LiveActor,
) -> ([ContainerFixture; 2], Vec<(String, Value)>) {
    let reader = Some(reader);
    let root = build_container_fixture_impl(rng, ORG_ID, ROOT_ID, None, None, owner, reader);
    let parent = Some((ROOT_ID, &root));
    let archive =
        build_container_fixture_impl(rng, ORG_ID, ARCHIVE_ID, parent, None, owner, reader);
    let archive_path = projection_batch(ORG_ID, &[&root, &archive]);
    let folders = vec![
        (ROOT_ID.to_owned(), projection_batch(ORG_ID, &[&root])),
        (ARCHIVE_ID.to_owned(), archive_path),
    ];
    ([root, archive], folders)
}

/// A note held for the document that `creator` created in the private folder.
fn sync_note_created_by(
    creator: &LiveActor,
    local_id: &str,
    doc_id: &str,
) -> (NativeCallbackHost, WasmEngineState, Server) {
    let (host, mut state, actor, _) = setup_foreign_collision_engine();
    install_credentials_with_extra_signer(&host, &mut state, &actor, creator);
    bind_note(&host, &mut state, local_id, doc_id);
    let (folder, document) = private_document(&host, &actor, doc_id, creator);
    let mut server = Server::new(doc_id, vec![folder], document);
    server.serve(&host, &mut state);
    (host, state, server)
}

pub(super) fn stranger() -> LiveActor {
    LiveActor::new(77, ORG_ID, "foreign-doc-user", "foreign-doc-dev")
}

#[test]
fn a_note_held_for_a_strangers_document_is_freed_with_its_text() {
    let doc_id = derive_stable_document_id(LOCAL_ID);
    let (host, mut state, mut server) = sync_note_created_by(&stranger(), LOCAL_ID, &doc_id);
    assert_eq!(server.read_sent(), Vec::<String>::new());
    assert!(
        !server.urls.iter().any(|url| url.contains("/blobs")),
        "no attachment leaves either: {:?}",
        server.urls
    );
    assert_parked_foreign_doc(&host, LOCAL_ID);

    // It stays readable in its folder, without the stranger's document.
    let mut storage = HostStoragePort::new(&host);
    let shown = get_document_projection(&mut storage, LOCAL_ID)
        .unwrap()
        .unwrap();
    assert_eq!(shown.container_id.as_deref(), Some(ROOT_ID));
    assert_eq!(shown.document_id, None);
    let links = list_document_container_links(&mut storage, &doc_id).unwrap();
    assert_eq!(links, Vec::<String>::new());
    let read = call_ok(
        &host,
        &mut state,
        "readDocument",
        &json!({ "localId": LOCAL_ID }),
    );
    assert_eq!(read["text"], TEXT, "{read}");

    // The incident names the note, once, and no later edit leaves.
    seed_local_doc(&host, &mut state, LOCAL_ID, "a private note, continued");
    let crawl = json!({ "containerId": ROOT_ID });
    let _ = call_ok(&host, &mut state, "syncRequestCrawl", &crawl);
    server.serve(&host, &mut state);
    assert_eq!(server.read_sent(), Vec::<String>::new());
    let [incident] = &incidents(&host)[..] else {
        panic!("one incident: {:?}", incidents(&host));
    };
    assert_eq!(incident.operation, "document.adoption.verify");
    assert_eq!(incident.object_id.as_deref(), Some(LOCAL_ID));
    assert_eq!(incident.occurrence_count, 1);
}

#[test]
fn a_note_held_for_a_strangers_document_by_an_id_from_a_purge_is_freed_too() {
    // After a purge the id comes from a secret of the user, not from the note.
    let doc_id = "30000000-0000-4000-8000-0000000000f9";
    let (host, mut state, actor, _) = setup_foreign_collision_engine();
    bind_note(&host, &mut state, LOCAL_ID, doc_id);
    let given = HostStoragePort::new(&host).exec(&SqlQuery {
        sql: r#"UPDATE "documents" SET recovery_document_id = ?1 WHERE local_id = ?2"#.to_owned(),
        bindings: [doc_id, LOCAL_ID]
            .map(|id| SqlValue::Text(id.to_owned()))
            .to_vec(),
    });
    assert_eq!(given.unwrap().rows_affected, 1);
    let (folder, document) = private_document(&host, &actor, doc_id, &stranger());
    let mut server = Server::new(doc_id, vec![folder], document);
    server.serve(&host, &mut state);
    assert_eq!(server.read_sent(), Vec::<String>::new());
    assert_parked_foreign_doc(&host, LOCAL_ID);
    assert_eq!(incidents(&host).len(), 1);
}

#[test]
fn a_note_created_with_another_key_of_its_user_syncs() {
    // Another device of the user, or the key that a renewal replaced, has created it.
    let doc_id = derive_stable_document_id(LOCAL_ID);
    for device in ["another-device", "a-replaced-root-key"] {
        let creator = LiveActor::new(78, ORG_ID, USER_ID, device);
        let (host, _, server) = sync_note_created_by(&creator, LOCAL_ID, &doc_id);
        assert_syncs(&host, &server, LOCAL_ID);
    }
}

#[test]
fn a_document_that_came_from_somebody_else_syncs() {
    let doc_id = "30000000-0000-4000-8000-0000000000f6";
    let (host, _, server) = sync_note_created_by(&stranger(), doc_id, doc_id);
    assert_syncs(&host, &server, doc_id);
}

#[test]
fn a_reset_does_not_turn_somebody_elses_document_into_a_note_made_here() {
    let doc_id = "30000000-0000-4000-8000-0000000000f7";
    let (host, mut state, mut server) = sync_note_created_by(&stranger(), doc_id, doc_id);
    let reset = json!({ "organizationId": ORG_ID });
    let _ = call_ok(&host, &mut state, "clearRemoteSyncState", &reset);
    upsert_root(&host, &mut state);
    let mut storage = HostStoragePort::new(&host);
    let row = get_document(&mut storage, "documents", doc_id)
        .unwrap()
        .unwrap();
    assert_eq!(row.document_id, None);
    assert_eq!(row.recovery_document_id.as_deref(), Some(doc_id));

    // Its creator was first to create it again. The copy here keeps its text.
    server.create_status = already_exists();
    server.pushed.clear();
    let crawl = json!({ "containerId": ROOT_ID });
    let _ = call_ok(&host, &mut state, "syncRequestCrawl", &crawl);
    server.serve(&host, &mut state);
    assert_eq!(server.read_sent(), Vec::<String>::new());
    assert_parked_foreign_doc(&host, doc_id);
    assert_eq!(incidents(&host), Vec::new());
    let read = call_ok(
        &host,
        &mut state,
        "readDocument",
        &json!({ "localId": doc_id }),
    );
    assert_eq!(read["text"], TEXT, "{read}");

    // An earlier version took the id back from a listing. Everybody was honest.
    storage
        .exec(&SqlQuery {
            sql: r#"UPDATE "documents" SET document_id = ?1, sync_failure_code = NULL,
                    sync_failure_message = NULL, sync_failure_attempted_at = NULL
                    WHERE local_id = ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Text(doc_id.to_owned())],
        })
        .unwrap();
    let again = json!({ "localId": doc_id, "documentId": doc_id });
    let _ = call_ok(&host, &mut state, "syncRequestDocumentSync", &again);
    server.serve(&host, &mut state);
    assert_syncs(&host, &server, doc_id);
}

#[test]
fn a_profile_that_another_admin_created_syncs() {
    let local_id = format!("org-profile:{ORG_ID}");
    let doc_id = derive_stable_document_id(&local_id);
    let (host, _, server) = sync_note_created_by(&stranger(), &local_id, &doc_id);
    assert_syncs(&host, &server, &local_id);
}

#[test]
fn a_note_that_somebody_else_moved_syncs_and_follows_the_move() {
    let (host, mut state, actor, foreign) = setup_foreign_collision_engine();
    let doc_id = derive_stable_document_id(LOCAL_ID);
    let mut rng = HostRng::new(&host);
    let ([root, archive], folders) = root_and_archive(&mut rng, &actor, &foreign);
    let document = build_moved_doc_projection(
        &mut rng,
        (ORG_ID, &doc_id),
        [(ROOT_ID, &root), (ARCHIVE_ID, &archive)],
        (&actor, &foreign),
    );
    bind_note(&host, &mut state, LOCAL_ID, &doc_id);
    let mut server = Server::new(&doc_id, folders, document);
    server.serve(&host, &mut state);
    assert_syncs(&host, &server, LOCAL_ID);
    let links = list_document_container_links(&mut HostStoragePort::new(&host), &doc_id).unwrap();
    assert_eq!(links, vec![ARCHIVE_ID.to_owned()]);
}

/// The user moves the note to the archive. `since` is when the server got that folder.
pub(super) fn move_note_to_archive(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    doc_id: &str,
    since: &Value,
) {
    bind_note(host, state, LOCAL_ID, doc_id);
    let moved = move_to_archive(host, state, since);
    assert_eq!(moved["intentEnqueued"], json!(true), "{moved}");
}

/// Moves the note as it is.
pub(super) fn move_to_archive(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    since: &Value,
) -> Value {
    let folder = json!({
        "id": ARCHIVE_ID, "organizationId": ORG_ID, "parentId": ROOT_ID,
        "displayName": "Archive", "effectiveAccessLevel": "admin", "serverCreatedAt": since,
    });
    let _ = call_ok(host, state, "upsertContainer", &folder);
    let to_archive = json!({
        "localId": LOCAL_ID, "targetContainerId": ARCHIVE_ID,
        "addContainerIds": [ARCHIVE_ID], "removeContainerIds": [ROOT_ID],
    });
    call_ok(host, state, "relinkDocument", &to_archive)
}

#[test]
fn a_note_that_its_user_is_moving_syncs_and_keeps_its_waiting_move() {
    let (host, mut state, actor, _) = setup_foreign_collision_engine();
    let doc_id = derive_stable_document_id(LOCAL_ID);
    // Both the move and the note's text wait until the server has the folder,
    // while the read still verifies the document and keeps the waiting move.
    move_note_to_archive(&host, &mut state, &doc_id, &Value::Null);

    // The server still has the document in the old folder.
    let (folder, document) = private_document(&host, &actor, &doc_id, &actor);
    let mut server = Server::new(&doc_id, vec![folder], document);
    server.serve(&host, &mut state);
    assert!(
        server.urls.iter().any(|url| url.ends_with("/sync")),
        "{:?}",
        server.urls
    );
    assert_eq!(server.read_sent(), Vec::<String>::new());
    assert_eq!(incidents(&host), Vec::new());
    assert_adopted(&host, LOCAL_ID, &doc_id);
    let mut storage = HostStoragePort::new(&host);
    let links = list_document_container_links(&mut storage, &doc_id).unwrap();
    assert_eq!(links, vec![ARCHIVE_ID.to_owned()]);
    let placement = LocalIntentLane::DocumentPlacement;
    let waiting = get_local_intent(&mut storage, placement, &doc_id).unwrap();
    assert_eq!(waiting.unwrap().target_container_id, ARCHIVE_ID);
}

#[test]
fn listing_every_folder_from_the_start_binds_no_note_that_waits_for_its_create() {
    let (host, mut state, actor, _) = setup_foreign_collision_engine();
    let doc_id = derive_stable_document_id(LOCAL_ID);
    seed_local_doc(&host, &mut state, LOCAL_ID, TEXT);
    let (folder, document) = private_document(&host, &actor, &doc_id, &actor);
    let mut server = Server::new(&doc_id, vec![folder], document);
    server.serve(&host, &mut state);
    assert_eq!(server.creates, 1);

    // A repair after an update asks for this, and the next start lists every such
    // folder, while the create still gets no answer.
    request_document_lane_revalidations(
        &mut HostStoragePort::new(&host),
        &[DocumentLaneRevalidation {
            container_id: ROOT_ID.to_owned(),
            revision: format!("{FULL_RESCAN_REVALIDATION_PREFIX}manifest-epochs"),
            requested_at: "2026-04-07T00:00:00.000Z".to_owned(),
        }],
    )
    .unwrap();
    let listings = |server: &Server| {
        let lists = |url: &&String| url.ends_with("/containers/documents/query");
        server.urls.iter().filter(lists).count()
    };
    server.urls.clear();
    let crawl = json!({ "containerId": ROOT_ID });
    let _ = call_ok(&host, &mut state, "syncRequestCrawl", &crawl);
    server.serve(&host, &mut state);
    let note = |host: &NativeCallbackHost| {
        let mut storage = HostStoragePort::new(host);
        let row = get_document(&mut storage, "documents", LOCAL_ID).unwrap();
        row.unwrap().document_id
    };
    assert_eq!(note(&host), None);
    assert_eq!(server.read_sent(), Vec::<String>::new());
    assert_eq!(
        listings(&server),
        1,
        "no loop while it waits: {:?}",
        server.urls
    );
    let mut storage = HostStoragePort::new(&host);
    let owed = list_owed_document_lane_containers(&mut storage).unwrap();
    assert_eq!(owed, vec![ROOT_ID.to_owned()], "the folder stays owed");

    server.create_status = already_exists();
    let _ = call_ok(&host, &mut state, "syncRequestCrawl", &crawl);
    server.serve(&host, &mut state);
    assert_syncs(&host, &server, LOCAL_ID);
    let owed = list_owed_document_lane_containers(&mut storage).unwrap();
    assert_eq!(owed, Vec::<String>::new());
}

#[test]
fn a_new_device_adopts_a_note_in_a_folder_that_only_the_page_has_loaded() {
    // No pass has read the folder before the refusal. The user or a colleague owns it.
    let doc_id = derive_stable_document_id(LOCAL_ID);
    for is_shared in [false, true] {
        let (host, mut state, actor, colleague) = setup_foreign_collision_engine();
        seed_local_doc(&host, &mut state, LOCAL_ID, TEXT);
        let owner = if is_shared { &colleague } else { &actor };
        let (folder, document) = private_document(&host, owner, &doc_id, &actor);
        let mut server = Server::new(&doc_id, vec![folder], document);
        server.create_status = already_exists();
        server.serve(&host, &mut state);
        assert_eq!(server.creates, 1, "{:?}", server.urls);
        assert_syncs(&host, &server, LOCAL_ID);
    }
}

#[test]
fn an_adopted_note_is_read_once_also_without_text_to_send() {
    let (host, mut state, actor, _) = setup_foreign_collision_engine();
    let doc_id = derive_stable_document_id(LOCAL_ID);
    seed_local_doc(&host, &mut state, LOCAL_ID, TEXT);
    let (folder, document) = private_document(&host, &actor, &doc_id, &actor);
    let mut server = Server::new(&doc_id, vec![folder], document);
    // An earlier create had carried all of its text, so nothing is queued behind it.
    forget_unsent_text(&host);
    server.create_status = already_exists();
    server.serve(&host, &mut state);
    assert_eq!(server.creates, 1);
    assert_adopted(&host, LOCAL_ID, &doc_id);
    let lists = |url: &String| url.ends_with("/containers/documents/query");
    assert!(!server.urls.iter().any(lists), "{:?}", server.urls);
    let reads = |url: &&String| url.ends_with("/sync") || url.ends_with("/pulls/query");
    assert_eq!(
        server.urls.iter().filter(reads).count(),
        1,
        "{:?}",
        server.urls
    );
}
