//! `CheckDocumentFiles`: when a file is held, lost, not here yet, or not readable. And
//! what an open document says about the files that it shows.
#![allow(clippy::unwrap_used)]

use tearleads_client::ports::BulkCryptoPort as _;
use tearleads_client::repos::attachments::{
    delete_pending_attachment, list_attachment_blob_projections, list_pending_attachments,
    upsert_attachment_blob_projection, upsert_pending_attachment,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::hex_lower;
use tearleads_proto::engine::v1::document_session_edit::Edit;
use tearleads_proto::engine::v1::{
    AddAttachmentsSessionEdit, CheckDocumentFilesRequest, CheckDocumentFilesResponse,
    DocumentAttachmentCopy, DocumentAttachmentEditInput, DocumentFileRef, DocumentFileState,
    InstallBlobKeyRequest, InstallBlobKeyResponse, RemoveAttachmentsSessionEdit,
};
use tearleads_proto::v1::ErrorCode;

use crate::containers::tests_proto_containers::{boot_root, create_child};
use crate::documents::tests_proto_documents::doc_rpc;
use crate::documents::tests_proto_sessions::{edit_document, open_doc_session};
use crate::host_bridge::HostStoragePort;
use crate::sync::tests_sync_credentials_device::run_sql;
use crate::tests_proto_dispatch::ProtoHarness;

const PLAN: &[u8] = b"the plan";
const PHOTO: &[u8] = b"the photo";
const FETCHED: &str = "blob-server-blob";

fn sha(bytes: &[u8]) -> String {
    hex_lower(&PureRustBulkCrypto.sha256(bytes))
}

fn local(bytes: &[u8]) -> String {
    format!("blob-local-{}", sha(bytes))
}

fn seeded(bytes: &[u8]) -> String {
    format!("blob-seed-{}", sha(bytes))
}

fn install_key(h: &mut ProtoHarness) {
    let request = InstallBlobKeyRequest {
        blob_key: vec![0x42_u8; 32],
        blob_namespace: "ns-files".to_owned(),
        allow_local_seeding: false,
    };
    let method = "tearleads.engine.v1.EngineSystemService/InstallBlobKey";
    let _: InstallBlobKeyResponse = h.call(method, &request).unwrap();
}

/// A device with the note "note", whose slot "slot" has the plan.
fn device() -> ProtoHarness {
    let mut h = ProtoHarness::open_migrated().unwrap();
    let _ = boot_root(&mut h, "root", "org-sess").unwrap();
    let _ = create_child(&mut h, "root", "org-sess", "folder", "Folder", true).unwrap();
    install_key(&mut h);
    let _ = open_doc_session(&mut h, "note", "folder", "note", "seed", "text").unwrap();
    let _ = edit_document(&mut h, "note", attach("slot", PLAN)).unwrap();
    h
}

fn attach(slot_id: &str, bytes: &[u8]) -> Edit {
    let file = DocumentAttachmentEditInput {
        slot_id: slot_id.to_owned(),
        name: "plan.txt".to_owned(),
        mime_type: None,
        data: bytes.to_vec(),
    };
    Edit::AddAttachments(AddAttachmentsSessionEdit {
        attachments: vec![file],
        settle_deferred_initial_update: true,
    })
}

/// What the last sync has fetched into the slot of the note, under a name of its own.
fn fetched(h: &ProtoHarness, bytes: &[u8]) {
    let mut storage = HostStoragePort::new(&h.host);
    let mut rows = list_attachment_blob_projections(&mut storage, "note").unwrap();
    let mut row = rows.pop().unwrap();
    row.blob_id = Some("server-blob".to_owned());
    row.storage_key = FETCHED.to_owned();
    row.content_sha256 = sha(bytes);
    upsert_attachment_blob_projection(&mut storage, &row).unwrap();
    let mut blobs = h.host.blobs.borrow_mut();
    let encrypted = blobs.get(&local(PLAN)).cloned().unwrap();
    let _ = blobs.insert(FETCHED.to_owned(), encrypted);
}

fn asked(local_id: &str, slot_id: &str, bytes: &[u8]) -> CheckDocumentFilesRequest {
    CheckDocumentFilesRequest {
        local_id: local_id.to_owned(),
        files: vec![DocumentFileRef {
            slot_id: slot_id.to_owned(),
            content_sha256: sha(bytes),
        }],
    }
}

fn check(h: &mut ProtoHarness, slot_id: &str, bytes: &[u8]) -> (DocumentFileState, Option<String>) {
    let request = asked("note", slot_id, bytes);
    let mut answer: CheckDocumentFilesResponse =
        h.call(&doc_rpc("CheckDocumentFiles"), &request).unwrap();
    let file = answer.files.pop().unwrap();
    assert_eq!((file.slot_id.as_str(), answer.files.len()), (slot_id, 0));
    (file.state(), file.storage_key)
}

/// Takes a file away without the engine, as a browser that clears its storage does.
fn lose(h: &ProtoHarness, storage_key: &str) {
    let lost = h.host.blobs.borrow_mut().remove(storage_key);
    assert!(lost.is_some(), "{storage_key}");
}

/// Stores the encrypted plan under another key too. Nothing here can open it there.
fn put_unreadable(h: &ProtoHarness, storage_key: &str) {
    let mut blobs = h.host.blobs.borrow_mut();
    let _ = blobs.insert(storage_key.to_owned(), b"no encrypted file".to_vec());
}

#[test]
fn a_recorded_file_is_held_until_it_is_gone() {
    let mut h = device();
    let held = (DocumentFileState::Held, Some(local(PLAN)));
    assert_eq!(check(&mut h, "slot", PLAN), held);
    lose(&h, &local(PLAN));
    assert_eq!(check(&mut h, "slot", PLAN), (DocumentFileState::Lost, None));
}

#[test]
fn a_file_without_a_record_is_found_by_its_content() {
    let mut h = device();
    let held = (DocumentFileState::Held, Some(local(PLAN)));
    assert_eq!(check(&mut h, "new-slot", PLAN), held);
    let not_yet_here = (DocumentFileState::NotYetHere, None);
    assert_eq!(check(&mut h, "new-slot", PHOTO), not_yet_here);

    // The demo data has files under other names.
    let plan = h.host.blobs.borrow().get(&local(PLAN)).cloned().unwrap();
    let _ = h.host.blobs.borrow_mut().insert(seeded(PHOTO), plan);
    let demo = (DocumentFileState::Held, Some(seeded(PHOTO)));
    assert_eq!(check(&mut h, "new-slot", PHOTO), demo);
}

/// The slot names the photo by now, and its first download is still due. The sync
/// does not ask for it by itself once the older file is gone.
#[test]
fn a_slot_with_an_older_file_is_lost_only_with_that_file() {
    let mut h = device();
    let not_yet_here = (DocumentFileState::NotYetHere, None);
    assert_eq!(check(&mut h, "slot", PHOTO), not_yet_here);
    lose(&h, &local(PLAN));
    assert_eq!(
        check(&mut h, "slot", PHOTO),
        (DocumentFileState::Lost, None)
    );
}

#[test]
fn a_removed_slot_has_no_record() {
    let mut h = device();
    let remove = RemoveAttachmentsSessionEdit {
        slot_ids: vec!["slot".to_owned()],
    };
    let _ = edit_document(&mut h, "note", Edit::RemoveAttachments(remove)).unwrap();
    let rows =
        list_attachment_blob_projections(&mut HostStoragePort::new(&h.host), "note").unwrap();
    assert!(rows.iter().all(|row| row.detached_at.is_some()));
    assert_eq!(rows.len(), 1);
    let _ = h.host.blobs.borrow_mut().remove(&local(PLAN));
    let not_yet_here = (DocumentFileState::NotYetHere, None);
    assert_eq!(check(&mut h, "slot", PLAN), not_yet_here);
}

/// The server's file can arrive in a slot while a newer one waits for its upload.
#[test]
fn the_file_that_waits_for_its_upload_counts() {
    let mut h = device();
    fetched(&h, PHOTO);
    lose(&h, &local(PLAN));
    assert_eq!(check(&mut h, "slot", PLAN), (DocumentFileState::Lost, None));
}

#[test]
fn a_fetched_file_is_held_under_its_own_key() {
    let mut h = device();
    fetched(&h, PLAN);
    let mut storage = HostStoragePort::new(&h.host);
    assert!(delete_pending_attachment(&mut storage, "note", "slot").unwrap());
    lose(&h, &local(PLAN));
    let held = (DocumentFileState::Held, Some(FETCHED.to_owned()));
    assert_eq!(check(&mut h, "slot", PLAN), held);
}

/// Otherwise the note would name a file that nobody has.
#[test]
fn a_file_that_cannot_be_stored_is_not_attached() {
    let mut h = device();
    h.host.fill_disk();
    let refused = edit_document(&mut h, "note", attach("other", PHOTO));
    let err = refused.expect_err("disk full must refuse");
    assert!(err.to_string().contains("no space left"), "{err}");
    let mut storage = HostStoragePort::new(&h.host);
    let rows = list_attachment_blob_projections(&mut storage, "note").unwrap();
    let slots: Vec<_> = rows.iter().map(|row| row.slot_id.as_str()).collect();
    assert_eq!(slots, ["slot"]);
}

#[test]
fn a_file_that_cannot_be_opened_is_not_lost() {
    let mut h = device();
    let unreadable = (DocumentFileState::Unreadable, None);
    put_unreadable(&h, &local(PLAN));
    assert_eq!(check(&mut h, "slot", PLAN), unreadable);
    assert_eq!(check(&mut h, "new-slot", PLAN), unreadable);
}

/// What the open note says about the file in its slot, and the key of that file.
fn shown(h: &mut ProtoHarness) -> (DocumentAttachmentCopy, Option<String>) {
    let answer = open_doc_session(h, "note", "folder", "note", "seed", "text").unwrap();
    let snapshot = answer.snapshot.unwrap();
    let file = snapshot.attachments.first().unwrap();
    assert_eq!(
        (file.slot_id.as_str(), snapshot.attachments.len()),
        ("slot", 1)
    );
    (file.copy(), file.storage_key.clone())
}

fn uploaded(h: &ProtoHarness) {
    let mut storage = HostStoragePort::new(&h.host);
    assert!(delete_pending_attachment(&mut storage, "note", "slot").unwrap());
}

#[test]
fn a_shown_file_waits_until_its_upload_has_ended() {
    let mut h = device();
    let waits = (DocumentAttachmentCopy::WaitsForUpload, Some(local(PLAN)));
    assert_eq!(shown(&mut h), waits);
    uploaded(&h);
    let settled = (DocumentAttachmentCopy::Unspecified, Some(local(PLAN)));
    assert_eq!(shown(&mut h), settled);
}

#[test]
fn a_shown_file_that_the_document_does_not_record_differs() {
    let mut h = device();
    fetched(&h, PHOTO);
    // The one that waits is shown, and that is the recorded one.
    let waits = (DocumentAttachmentCopy::WaitsForUpload, Some(local(PLAN)));
    assert_eq!(shown(&mut h), waits);
    uploaded(&h);
    let differs = (DocumentAttachmentCopy::Differs, Some(FETCHED.to_owned()));
    assert_eq!(shown(&mut h), differs);
}

/// Another device has replaced the file before this one could send its own.
#[test]
fn a_waiting_file_that_the_document_does_not_record_differs() {
    let mut h = device();
    let mut storage = HostStoragePort::new(&h.host);
    let mut row = list_pending_attachments(&mut storage, "note")
        .unwrap()
        .remove(0);
    row.content_sha256 = sha(PHOTO);
    upsert_pending_attachment(&mut storage, &row).unwrap();
    let differs = (DocumentAttachmentCopy::Differs, Some(local(PLAN)));
    assert_eq!(shown(&mut h), differs);
}

#[test]
fn nothing_is_said_about_a_file_that_was_never_here() {
    let mut h = device();
    uploaded(&h);
    run_sql(
        &h.host,
        r#"DELETE FROM "document_attachment_blob_projection";"#,
    );
    assert_eq!(shown(&mut h), (DocumentAttachmentCopy::Unspecified, None));
}

#[test]
fn a_locked_store_or_an_incomplete_question_gets_no_answer() {
    let mut h = device();
    let method = doc_rpc("CheckDocumentFiles");
    for (local_id, slot_id) in [("", "slot"), ("note", "")] {
        let request = asked(local_id, slot_id, PLAN);
        h.expect_err(&method, &request, ErrorCode::InvalidArgument)
            .unwrap();
    }
    h.state.blob_encryption = None;
    let request = asked("note", "slot", PLAN);
    h.expect_err(&method, &request, ErrorCode::InvalidArgument)
        .unwrap();
}
