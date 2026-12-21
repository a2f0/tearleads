//! Bob may no longer write to a note while an edit of his waits to be sent.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::attachments::{PendingAttachmentRecord, upsert_pending_attachment};
use tearleads_client::repos::documents::{
    DocumentSyncFailure, WRITE_ACCESS_DENIED_REFUSAL_CODE, set_document_sync_failure,
};

use crate::sync_container_query_helpers::encode_document_query_response;
use crate::sync_container_stale_projection_helpers::folder_in;
use crate::sync_container_test_helpers::{make_root_plan, status_resp};
use crate::test_support::TestRng;

use super::SyncError;
use super::content_key_signer_fixture::{BundleSpec, DOC, ORG, SIGNED_AT, link_document};
use super::content_key_signer_folder::{FIRST_KEY, twin};
use super::mutations::rebase_container_writer_projection;
use super::step_doc_refused::may_write;
use super::step_doc_refused_fixtures::{ALICES, BOBS, Note};
use super::step_repair_stale_tests::lane_of;

/// Alice first let Bob write, and then only read. Returns both states.
fn lowered(note: &mut Note) -> (Value, Value) {
    let created = note.folder.created.clone();
    let write = note.share(&created, "write");
    let read = note.share(&write, "read");
    (write, read)
}

/// A note in a folder where Alice gave Bob `"write"`.
fn shared_for_writing() -> (Note, Value) {
    let mut note = Note::new();
    let created = note.folder.created.clone();
    let write = note.share(&created, "write");
    let served = note.at(&write);
    (note, served)
}

#[test]
fn newer_text_arrives_although_the_waiting_edit_may_not_be_sent() {
    let mut note = Note::new();
    let (_, read) = lowered(&mut note);
    let served = note.at(&read);
    note.alice_writes(&served);
    let outcome = note.sync(&[&served], true);
    outcome.result.unwrap();
    assert_eq!(outcome.sent, [] as [Value; 0], "the edit was sent");
    // The access is read once more before the edit counts as refused.
    assert_eq!(outcome.folder_reads, 2);
    note.assert_edit_kept("first pass");
    assert_eq!(note.device.incident_codes(), [] as [String; 0]);

    // It stays like this from pass to pass, and nothing discards the edit.
    for pass in 0..3 {
        let outcome = note.sync(&[&served], true);
        outcome.result.unwrap();
        assert_eq!(outcome.sent, [] as [Value; 0], "{pass}");
        note.assert_edit_kept("later pass");
    }
}

/// A note whose edit was held while Bob could only read, followed by Alice giving
/// him `"write"` again. Returns the note and its newly served projection.
fn restored_after_refusal() -> (Note, Value) {
    let mut note = Note::new();
    let (_, read) = lowered(&mut note);
    let served = note.at(&read);
    note.alice_writes(&served);
    note.sync(&[&served], true).result.unwrap();
    note.assert_edit_kept("while he may only read");

    let write = note.share(&read, "write");
    let served = note.at(&write);
    (note, served)
}

#[test]
fn the_edit_is_sent_and_the_reason_goes_once_the_user_may_write_again() {
    let (mut note, served) = restored_after_refusal();
    let outcome = note.sync(&[&served], false);
    outcome.result.unwrap();
    assert_eq!(outcome.sent.len(), 1);
    assert_eq!(note.device.queued(), 0);
    assert_eq!(note.stored_reason(), None);
    let text = note.text();
    assert!(text.contains(ALICES) && text.contains(BOBS), "{text}");
}

/// The device still has the folder as it was before Alice let Bob write again.
#[test]
fn access_that_came_back_is_noticed_before_the_edit_counts_as_refused() {
    let mut note = Note::new();
    let (_, read) = lowered(&mut note);
    let write = note.share(&read, "write");
    let (before, now) = (note.at(&read), note.at(&write));
    note.alice_writes(&now);
    let outcome = note.sync(&[&before, &now], false);
    outcome.result.unwrap();
    assert_eq!(outcome.sent.len(), 1);
    assert_eq!(note.device.queued(), 0);
    assert_eq!(note.stored_reason(), None);
    assert!(note.text().contains(ALICES));
}

/// The device has the folder as it was while Bob could write. The server refuses
/// the edit, and the folder that Alice signed since bears it out.
#[test]
fn a_refusal_that_the_signed_folder_bears_out_is_stored() {
    let mut note = Note::new();
    let (write, read) = lowered(&mut note);
    let (before, now) = (note.at(&write), note.at(&read));
    note.alice_writes(&now);
    let outcome = note.sync(&[&before, &now], true);
    outcome.result.unwrap();
    assert_eq!(outcome.sent.len(), 1);
    note.assert_edit_kept("refused");
}

/// A 403 is only the server's word. The folder that Alice signed lets Bob write, so
/// nobody is asked to discard the edit, and it is tried again.
#[test]
fn a_refusal_that_the_signed_folder_contradicts_is_not_stored() {
    let (mut note, served) = shared_for_writing();
    note.alice_writes(&served);
    for pass in 0..2 {
        let outcome = note.sync(&[&served], true);
        assert!(outcome.is_refused(), "{pass}: {:?}", outcome.result);
        assert_eq!(outcome.sent.len(), 1, "{pass}");
        assert_eq!(note.stored_reason(), None, "{pass}");
        assert_eq!(note.device.queued(), 1, "{pass}");
        assert!(note.text().contains(ALICES), "{pass}: the text is missing");
    }

    let outcome = note.sync(&[&served], false);
    outcome.result.unwrap();
    assert_eq!(outcome.sent.len(), 1);
    assert_eq!(note.device.queued(), 0);
}

/// Alice lets Bob write again, and the server goes on refusing. The reason that was
/// right before must not go on asking him to discard his edit.
#[test]
fn a_stored_reason_goes_once_the_signed_folder_contradicts_it() {
    let (mut note, served) = restored_after_refusal();
    let outcome = note.sync(&[&served], true);
    assert!(outcome.is_refused(), "{:?}", outcome.result);
    assert_eq!(outcome.sent.len(), 1);
    assert_eq!(note.stored_reason(), None);
    assert_eq!(note.device.queued(), 1);
}

/// Nothing changes for somebody who may write: no second read of the folder.
#[test]
fn an_edit_of_someone_who_may_write_costs_no_further_read() {
    let (mut note, served) = shared_for_writing();
    let outcome = note.sync(&[&served], false);
    outcome.result.unwrap();
    assert_eq!((outcome.sent.len(), outcome.folder_reads), (1, 1));
}

/// The server says which folders of a note the user cannot open. If it names the one
/// that lets them write there, the verified folder counts, and not the list it is in.
#[test]
fn a_folder_counts_whichever_list_the_server_puts_it_in() {
    let mut note = Note::new();
    let (write, read) = lowered(&mut note);
    let lane = lane_of(&note.folder.bob);
    let served = note.at(&read);
    for (opened, not_opened, allowed) in [
        (vec![&read], vec![], false),
        (vec![&write], vec![], true),
        (vec![&read], vec![&write], true),
        (vec![], vec![&read], false),
    ] {
        let mut served = served.clone();
        served["authorizingContainerPaths"] = json!(opened);
        served["linkedContainerPublicPaths"] = json!(not_opened);
        assert_eq!(may_write(&lane, &served).unwrap(), allowed);
    }
}

/// `403 organization_two_factor_required` is an organization challenge, not lost
/// write access: propagate it directly without checking folders or storing a refusal.
#[test]
fn two_factor_required_403_is_not_treated_as_lost_write_access() {
    let (mut note, served) = shared_for_writing();
    let mut folder_reads = 0usize;
    let pass = note.device.sync_answering(&[&note.alice], |_, request| {
        if request.url.ends_with("/documents/writer-projections/query") {
            folder_reads += 1;
            return Some(encode_document_query_response(&served));
        }
        if request.url.ends_with(&format!("/documents/{DOC}/sync")) {
            return Some(status_resp(
                403,
                &json!({
                    "code": "organization_two_factor_required",
                    "error": "Organization requires two-factor authentication",
                }),
            ));
        }
        None
    });
    assert!(
        matches!(
            pass.result,
            Err(SyncError::HttpStatus { status: 403, code: Some(ref code), .. })
                if code == "organization_two_factor_required"
        ),
        "{:?}",
        pass.result
    );
    assert_eq!(folder_reads, 1);
    assert_eq!(note.stored_reason(), None);
    assert_eq!(note.device.queued(), 1);
}

/// If a stale-KEK folder needs repair and the author has lost write access to it,
/// `step_repair_ancestors` must check write access so newer text still arrives.
#[test]
fn stale_folder_repair_refusal_still_pulls_and_stores_write_access_denied() {
    let mut note = Note::new();
    let alice = twin(&note.alice);
    let root_with_bob = note.folder.shared_with_bob("write");
    let sub = folder_in(&mut note.folder.rng, &root_with_bob, "ctr-sub", &alice);
    let sub_write = note.share(&sub, "write");
    let sub_read = note.share(&sub_write, "read");
    let root_rotated = note.folder.without_bob(&root_with_bob);
    let sub_stale_write = rebase_container_writer_projection(&sub_write, &root_rotated).unwrap();
    let sub_stale_read = rebase_container_writer_projection(&sub_read, &root_rotated).unwrap();
    note.folder.document =
        link_document(&mut note.folder.rng, &sub_write, &alice, &FIRST_KEY, None);
    let current_read = note.at(&sub_read);
    note.alice_writes(&current_read);
    let (before, now) = (note.at(&sub_stale_write), note.at(&sub_stale_read));

    let outcome = note.sync_with_containers(&[&before, &now], &[&sub_stale_read], true);
    outcome.result.unwrap();
    assert_eq!(outcome.sent, [] as [Value; 0]);
    assert_eq!(outcome.folder_reads, 2);
    note.assert_edit_kept("stale ancestor repair refused");
}

/// On a multi-linked document with an unshared co-linked folder, honest read-only
/// projections omit `linkedContainerPublicPaths` (`writerProjection.ts`). Bob still
/// stores `write_access_denied`, receives newer text, and sends once write returns.
#[test]
fn a_multi_linked_note_with_an_unshared_folder_stores_write_access_denied() {
    let serve_multi =
        |note: &mut Note, alice: &_, shared: &Value, private: &Value, writer: bool| {
            let spec = BundleSpec {
                signer: alice,
                epoch: 1,
                key: &FIRST_KEY,
                opening: &[shared, private],
                targets: &[shared, private],
            };
            let mut served = note.folder.serve(&spec, &[shared, private]);
            served["authorizingContainerPaths"] = json!([shared]);
            served["linkedContainerPublicPaths"] = if writer {
                json!([{
                    "containerId": "ctr-private",
                    "containerKeyEpoch": 1,
                    "path": private["path"],
                }])
            } else {
                json!([])
            };
            served
        };
    for after_403 in [false, true] {
        let mut note = Note::new();
        let alice = twin(&note.alice);
        let (first_write, first_read) = lowered(&mut note);
        let private_other =
            make_root_plan(&mut TestRng(77), ORG, "ctr-private", &alice).writer_projection;
        let first_doc = link_document(&mut note.folder.rng, &first_write, &alice, &FIRST_KEY, None);
        note.folder.document = link_document(
            &mut note.folder.rng,
            &private_other,
            &alice,
            &FIRST_KEY,
            Some(&first_doc),
        );
        let served_write = serve_multi(&mut note, &alice, &first_write, &private_other, true);
        let served_read = serve_multi(&mut note, &alice, &first_read, &private_other, false);
        let alice_view = serve_multi(&mut note, &alice, &first_read, &private_other, true);
        note.alice_writes(&alice_view);

        let states: Vec<&Value> = if after_403 {
            vec![&served_write, &served_read]
        } else {
            vec![&served_read]
        };
        let outcome = note.sync(&states, true);
        let case = format!("after_403={after_403}: {:?}", outcome.result);
        outcome.result.unwrap();
        assert_eq!(outcome.sent.len(), usize::from(after_403), "{case}");
        note.assert_edit_kept(&case);

        let restored = note.share(&first_read, "write");
        let served_restored = serve_multi(&mut note, &alice, &restored, &private_other, true);
        let recovered = note.sync(&[&served_restored], false);
        recovered.result.unwrap();
        assert_eq!(recovered.sent.len(), 1, "{case}");
        assert_eq!(note.device.queued(), 0, "{case}");
        assert_eq!(note.stored_reason(), None, "{case}");
    }
}

/// Pulling new text on a reader note with zero queued edits and a pending
/// attachment must preserve `write_access_denied` until write access returns.
#[test]
fn pulling_new_text_preserves_refusal_for_pending_attachment_until_write_returns() {
    let mut note = Note::new();
    let (_, read) = lowered(&mut note);
    let served_read = note.at(&read);
    note.alice_writes(&served_read);
    let (app_kind, local_id) = (note.device.app_kind, note.device.local_id);
    let _ = note
        .device
        .storage
        .exec(&SqlQuery {
            sql: r#"DELETE FROM "document_history_updates" WHERE app_kind = ?1 AND local_id = ?2"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Text(local_id.to_owned()),
            ],
        })
        .unwrap();
    let _ = set_document_sync_failure(
        &mut note.device.storage,
        app_kind,
        local_id,
        &DocumentSyncFailure::Failed {
            code: Some(WRITE_ACCESS_DENIED_REFUSAL_CODE.to_owned()),
            message: "attachment waiting".to_owned(),
            attempted_at: SIGNED_AT.to_owned(),
        },
        SIGNED_AT,
    )
    .unwrap();
    let pending = PendingAttachmentRecord {
        upload: None,
        requeued: false,
        mime_type: None,
        byte_length: 12,
        slot_id: "slot-1".into(),
        name: "photo.jpg".into(),
        storage_key: "blob-1".into(),
        local_id: local_id.into(),
        created_at: SIGNED_AT.into(),
        content_sha256: "b".repeat(64),
    };
    upsert_pending_attachment(&mut note.device.storage, &pending).unwrap();

    note.sync(&[&served_read], true).result.unwrap();
    assert!(note.text().contains(ALICES));
    assert_eq!(
        note.stored_reason().as_deref(),
        Some(WRITE_ACCESS_DENIED_REFUSAL_CODE)
    );

    let write = note.share(&read, "write");
    let served_write = note.at(&write);
    note.sync(&[&served_write], false).result.unwrap();
    assert_eq!(note.stored_reason(), None);
}
