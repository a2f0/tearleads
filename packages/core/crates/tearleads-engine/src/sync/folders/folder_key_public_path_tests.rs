//! A document can be linked to a folder that its writer cannot open. Its key is
//! wrapped for that folder too, so that folder's key has to be current as well.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::attachments::list_pending_attachments;
use tearleads_client::repos::documents::replace_document_container_links;
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_client::repos::typed_places::{
    choose_shown_folders, confirm_held_place, has_held_place, save_signed_place,
};

use crate::blobs::PureRustBulkCrypto;
use crate::sync::mutations::rebase_container_writer_projection;
use crate::sync::tests::fixtures::served_folder::leaf_kek;
use crate::sync::tests::sync_container_query_helpers::share_container_at;
use crate::sync::tests::sync_container_stale_projection_helpers::{NOW, folder_in};
use crate::sync::tests::sync_container_test_helpers::SplitMixRng;
use crate::test_support::TestRng;

use super::FolderPublicKey;
use super::fixture::{DOCUMENT, HOME, NOTE, ROOT, Removed, SUB, device_from_before};
use super::repair_tests::sync_the_note;
use super::server_fixture::{Sent, Server, sync_the_file};
use crate::sync::SyncError;
use crate::sync::documents::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};

/// `document` after Alice linked it into `target`, or took it out of there,
/// before the removal. `folders` are those that it is in, and `target`.
pub(super) fn relinked(
    case: &mut Removed,
    document: Value,
    folders: &[&Value],
    (op, target): (DocumentLinkSetOp, &str),
) -> Value {
    let server = Server::of(folders, Some(&document));
    let mut lane = case.lane();
    lane.prime_verified_doc_projection(DOCUMENT.to_owned(), document);
    let mut before = device_from_before();
    std::mem::swap(&mut case.world.db, &mut before);
    let mut linked = None;
    let sent = case.run(lane, &server, |l| {
        let mut ports = crate::sync::MutationPorts::new(
            l.exec,
            l.db,
            l.client,
            &PureRustBulkCrypto,
            l.rng,
            l.held,
        );
        mutate_document_link_set(&mut ports, DOCUMENT, target, op, NOW)?;
        linked = l
            .exec
            .get_verified_doc_projection_for_reconcile(DOCUMENT)
            .cloned();
        Ok(())
    });
    std::mem::swap(&mut case.world.db, &mut before);
    sent.result.as_ref().unwrap();
    linked.unwrap()
}

/// `DOCUMENT` in `home`, after Alice linked it into `SUB` before the removal.
fn linked_into_sub(case: &mut Removed, home: &Value) -> Value {
    let (document, sub) = (case.document_in(home), case.made_in.clone());
    let change = (DocumentLinkSetOp::Link, SUB);
    relinked(case, document, &[home, &sub], change)
}

/// Every signed state in `folders`, the older ones too.
pub(super) fn states_of(folders: &[&Value]) -> Value {
    let list = |value: &Value| value.as_array().unwrap().clone();
    let mut states: Vec<Value> = Vec::new();
    for folder in folders {
        let keks = list(&folder["containerKeks"]);
        let older = keks
            .iter()
            .map(|kek| list(&kek["containerManifestHistory"]));
        for state in list(&folder["path"]).into_iter().chain(older.flatten()) {
            if !states
                .iter()
                .any(|known| known["manifestHash"] == state["manifestHash"])
            {
                states.push(state);
            }
        }
    }
    Value::Array(states)
}

/// `document` as it is served to Carol, who can open `home` but not `sub`.
/// `made_in` is `sub` as it was when the document was linked into it.
pub(super) fn served_to_carol(
    document: &Value,
    home: &Value,
    sub: &Value,
    made_in: &Value,
) -> Value {
    let mut served = document.clone();
    served["authorizingContainerPaths"] = json!([home]);
    served["linkedContainerPublicPaths"] = json!([{
        "containerId": SUB,
        "containerKeyEpoch": leaf_kek(sub)["containerKeyEpoch"],
        "path": sub["path"],
    }]);
    served["documentContainerManifestHistory"] = states_of(&[home, sub, made_in]);
    served
}

/// Carol's device with the note, and what the server has of `HOME` and `DOCUMENT`.
/// The key of `SUB` is `outdated` or not.
fn with_carols_note(outdated: bool) -> (Removed, Value, Value) {
    let mut case = Removed::new();
    let (alice, carol) = (&case.world.alice, &case.world.carol);
    let home = &case.world.other.writer_projection;
    let rng = &mut SplitMixRng(0xCA02);
    let (home, _) = share_container_at(rng, home, alice, carol, "write", NOW);
    let document = linked_into_sub(&mut case, &home);
    let sub = if outdated {
        case.stale.clone()
    } else {
        case.made_in.clone()
    };
    let document = served_to_carol(&document, &home, &sub, &case.made_in);
    if !outdated {
        case.world.db = device_from_before();
    }
    save_signed_place(
        &mut case.world.db,
        ROOT,
        None,
        r#"["user:alice","user:bob"]"#,
    )
    .unwrap();
    save_signed_place(&mut case.world.db, SUB, Some(ROOT), "[]").unwrap();
    case.write_note(Some(DOCUMENT), HOME);
    replace_document_container_links(&mut case.world.db, DOCUMENT, &[HOME, SUB], NOW).unwrap();
    choose_shown_folders(&mut case.world.db, NOTE).unwrap();
    (case, home, document)
}

fn assert_waits_for_sub(sent: &Sent) {
    match &sent.result {
        Err(SyncError::ContainerKekRepairInaccessible { container_id }) => {
            assert_eq!(container_id, SUB);
        }
        other => panic!("{other:?}: {:?}", sent.steps()),
    }
}

/// The file is kept, and not uploaded anew with every attempt.
#[test]
fn a_file_is_not_uploaded_while_its_key_cannot_be_wrapped() {
    for outdated in [false, true] {
        let (mut case, home, document) = with_carols_note(outdated);
        let mut blobs = case.attach_file();
        let server = Server::of(&[&home], Some(&document));
        let lane = case.lane_for(&case.world.carol);
        let sent = case.run(lane, &server, |l| sync_the_file(l, &mut blobs));
        let uploads = sent.bodies("/blobs/stages/multipart").len();
        assert_eq!(uploads, usize::from(!outdated), "{:?}", sent.result);
        let pending = list_pending_attachments(&mut case.world.db, NOTE).unwrap();
        assert_eq!(pending.len(), 1);
        if outdated {
            assert_waits_for_sub(&sent);
        }
    }
}

/// The folder's parent gets a new key while the file is on its way.
#[test]
fn a_second_attempt_at_a_file_is_checked_as_well() {
    let (mut case, home, document) = with_carols_note(false);
    case.nothing_queued();
    let mut blobs = case.attach_file();
    let changed = served_to_carol(&document, &home, &case.stale, &case.made_in);
    let server = Server::of(&[&home], Some(&document)).changing_to(changed);
    let lane = case.lane_for(&case.world.carol);
    let sent = case.run(lane, &server, |l| sync_the_file(l, &mut blobs));
    assert_waits_for_sub(&sent);

    let steps = sent.steps();
    let bound = |step: &&str| step.ends_with("/attachment-bindings");
    let first = steps.iter().position(bound).unwrap();
    let of_files = |step: &&str| step.contains("/blobs") || step.contains("/attachments");
    assert!(!steps[first + 1..].iter().any(of_files), "{steps:?}");
}

#[test]
fn an_edit_waits_for_a_co_linked_folder_that_others_must_renew() {
    for outdated in [false, true] {
        let (mut case, home, document) = with_carols_note(outdated);
        let server = Server::of(&[&home], Some(&document));
        let lane = case.lane_for(&case.world.carol);
        let sent = case.run(lane, &server, sync_the_note);
        let queued = list_queued_history_updates(&mut case.world.db, "documents", NOTE).unwrap();
        let pushed = sent.bodies("/sync").into_iter().any(|body| {
            let updates = body["outgoingUpdates"].as_array();
            updates.is_some_and(|updates| !updates.is_empty())
        });
        assert_eq!(pushed, !outdated, "{:?}: {:?}", sent.steps(), sent.result);
        assert_eq!(queued.len(), usize::from(outdated));
        if outdated {
            assert_waits_for_sub(&sent);
        } else {
            sent.result.unwrap();
        }
    }
}

/// A folder that this user cannot open is judged by its signed states alone.
#[test]
fn a_public_path_is_judged_by_its_signed_states() {
    let case = Removed::new();
    let public = |folder: &Value| folder["path"].as_array().unwrap().clone();
    let pinned = case.made_in["path"][0].clone();
    let document = |history: Value| {
        json!({
            "documentContainerManifestHistory": history,
            "authorizingContainerPaths": [],
            "linkedContainerPublicPaths": [{ "path": public(&case.stale) }],
        })
    };
    let judge = |folder: &Value, document: &Value| {
        FolderPublicKey::of_public_path(&public(folder), document)
            .unwrap()
            .for_wrapping()
            .map(str::to_owned)
    };
    // The state above is the one that the key of SUB was made under.
    let now = json!({ "linkedContainerPublicPaths": [{ "path": public(&case.made_in) }] });
    judge(&case.made_in, &now).unwrap();

    let label = "outdated, with or without the pinned state";
    for history in [json!([pinned]), json!([])] {
        match judge(&case.stale, &document(history)) {
            Err(SyncError::ContainerKekRepairInaccessible { container_id }) => {
                assert_eq!(container_id, SUB, "{label}");
            }
            other => panic!("{label}: {other:?}"),
        }
    }

    // ROOT changed since, but has the same key.
    let same_key = folder_in(
        &mut TestRng(97),
        &case.world.current,
        SUB,
        &case.world.alice,
    );
    let rng = &mut SplitMixRng(0x77);
    let (root, _) = share_container_at(
        rng,
        &case.world.current,
        &case.world.alice,
        &case.world.carol,
        "read",
        NOW,
    );
    let later = rebase_container_writer_projection(&same_key, &root).unwrap();
    let pinned = case.world.current["path"][0].clone();
    assert_eq!(pinned["state"]["containerId"], ROOT);
    judge(&later, &document(json!([pinned]))).unwrap();
}

/// An unreadable folder in `linkedContainerPublicPaths` wraps the document DEK for its readers too.
/// If the user typed only knowing `HOME`, unsent edits and attachments must hold until confirmed.
#[test]
fn unsent_work_holds_for_unconfirmed_linked_container_public_path() {
    let (mut case, home, document) = with_carols_note(false);
    // Keep only `HOME//` (Carol does not know `SUB` in linkedContainerPublicPaths).
    replace_document_container_links(&mut case.world.db, DOCUMENT, &[HOME], NOW).unwrap();
    case.world
        .db
        .exec(&SqlQuery {
            sql: "DELETE FROM document_typed_places WHERE container_id=?1".to_owned(),
            bindings: vec![SqlValue::Text(SUB.to_owned())],
        })
        .unwrap();

    let mut blobs = case.attach_file();
    let server = Server::of(&[&home], Some(&document));
    let edit_sent = case.run(case.lane_for(&case.world.carol), &server, sync_the_note);
    edit_sent.result.as_ref().unwrap();
    let pushed = edit_sent.bodies("/sync").into_iter().any(|body| {
        body["outgoingUpdates"]
            .as_array()
            .is_some_and(|updates| !updates.is_empty())
    });
    assert!(
        !pushed,
        "edit must not leak to unconfirmed linkedContainerPublicPaths"
    );
    assert!(has_held_place(&mut case.world.db, "documents", NOTE).unwrap());

    let file_sent = case.run(case.lane_for(&case.world.carol), &server, |l| {
        sync_the_file(l, &mut blobs)
    });
    file_sent.result.as_ref().unwrap();
    assert_eq!(
        file_sent.bodies("/blobs/stages/multipart").len(),
        0,
        "attachment must not upload to unconfirmed linkedContainerPublicPaths"
    );

    // Explicit confirmation of `SUB/ROOT//` clears the hold and lets the edit send.
    let expected_held = format!("{SUB}/{ROOT}//");
    assert!(confirm_held_place(&mut case.world.db, "documents", NOTE, &expected_held).unwrap());
    let confirmed_sent = case.run(case.lane_for(&case.world.carol), &server, sync_the_note);
    confirmed_sent.result.as_ref().unwrap();
    let pushed_after = confirmed_sent.bodies("/sync").into_iter().any(|body| {
        body["outgoingUpdates"]
            .as_array()
            .is_some_and(|updates| !updates.is_empty())
    });
    assert!(
        pushed_after,
        "edit should send once linkedContainerPublicPaths is confirmed"
    );
}

/// A `409 attachment_access_state_stale` bind refresh can return a document newly linked into an
/// unreadable shared folder. `RefreshBindAccess` must re-check `outgoing_attachments` and hold
/// instead of binding the pending attachment's DEK to the new readers.
#[test]
fn stale_bind_access_refresh_holds_when_document_gains_unconfirmed_public_path() {
    let mut case = Removed::new();
    let (alice, carol) = (&case.world.alice, &case.world.carol);
    let home = &case.world.other.writer_projection;
    let rng = &mut SplitMixRng(0xCA04);
    let (home, _) = share_container_at(rng, home, alice, carol, "write", NOW);
    let initial_doc = case.document_in(&home);
    let made_in = case.made_in.clone();
    let linked_doc = relinked(
        &mut case,
        initial_doc.clone(),
        &[&home, &made_in],
        (DocumentLinkSetOp::Link, SUB),
    );
    let refreshed_doc = served_to_carol(&linked_doc, &home, &made_in, &made_in);

    case.world.db = device_from_before();
    case.write_note(Some(DOCUMENT), HOME);
    case.nothing_queued();
    let mut blobs = case.attach_file();

    let server = Server::of(&[&home], Some(&initial_doc)).changing_access_to(refreshed_doc);
    let sent = case.run(case.lane_for(&case.world.carol), &server, |l| {
        sync_the_file(l, &mut blobs)
    });
    sent.result.as_ref().unwrap();
    assert_eq!(
        sent.bodies("/attachment-bindings").len(),
        1,
        "must not re-bind attachment after 409 refresh introduces unconfirmed shared folder: {:?}",
        sent.steps()
    );
    assert!(has_held_place(&mut case.world.db, "documents", NOTE).unwrap());
}
