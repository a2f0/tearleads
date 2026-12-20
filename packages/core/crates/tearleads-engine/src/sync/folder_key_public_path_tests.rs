//! A document can be linked to a folder that its writer cannot open. Its key is
//! wrapped for that folder too, so that folder's key has to be current as well.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::history::list_queued_history_updates;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::mutations::rebase_container_writer_projection;
use crate::sync_container_query_helpers::share_container_at;
use crate::sync_container_stale_projection_helpers::{NOW, folder_in};
use crate::sync_container_test_helpers::SplitMixRng;
use crate::test_support::TestRng;

use super::SyncError;
use super::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};
use super::folder_key_currency::FolderPublicKey;
use super::folder_key_currency_fixture::{
    DOCUMENT, HOME, NOTE, ROOT, Removed, SUB, device_from_before, last_kek,
};
use super::folder_key_repair_tests::sync_the_note;
use super::folder_key_server_fixture::Server;

/// `DOCUMENT` in `home`, after Alice linked it into `SUB` before the removal.
fn linked_into_sub(case: &mut Removed, home: &Value) -> Value {
    let document = case.document_in(home);
    let server = Server::of(&[home, &case.made_in], Some(&document));
    let mut lane = case.lane();
    lane.prime_verified_doc_projection(DOCUMENT.to_owned(), document);
    let mut before = device_from_before();
    std::mem::swap(&mut case.world.db, &mut before);
    let mut linked = None;
    let sent = case.run(lane, &server, |l| {
        let op = DocumentLinkSetOp::Link;
        let aes = &PureRustBulkCrypto;
        mutate_document_link_set(
            l.exec, l.db, l.client, aes, l.rng, l.held, DOCUMENT, SUB, op, NOW,
        )?;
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

/// Every signed state in `folders`, the older ones too.
fn states_of(folders: &[&Value]) -> Value {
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
fn served_to_carol(document: &Value, home: &Value, sub: &Value, made_in: &Value) -> Value {
    let mut served = document.clone();
    served["authorizingContainerPaths"] = json!([home]);
    served["linkedContainerPublicPaths"] = json!([{
        "containerId": SUB,
        "containerKeyEpoch": last_kek(sub)["containerKeyEpoch"],
        "path": sub["path"],
    }]);
    served["documentContainerManifestHistory"] = states_of(&[home, sub, made_in]);
    served
}

#[test]
fn an_edit_waits_for_a_co_linked_folder_that_others_must_renew() {
    for outdated in [false, true] {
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
        case.write_note(Some(DOCUMENT), HOME);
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
            match &sent.result {
                Err(SyncError::ContainerKekRepairInaccessible { container_id }) => {
                    assert_eq!(container_id, SUB);
                }
                other => panic!("{other:?}"),
            }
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
