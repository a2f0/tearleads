//! The user's own contact card has the same local name in every database of an
//! account. A card that is created again must not go on under the writer number of
//! the one before, whose changes the server already has.

#![allow(clippy::unwrap_used)]

use serde_json::json;
use tearleads_client::repos::documents::get_document;
use tearleads_engine::crdt::decode_version_vector;
use tearleads_engine::sync::derive_record_peer_id;

use crate::host_bridge::HostStoragePort;
use crate::tests_live_sync::{RUNTIME_SEED, USER_ID};
use crate::tests_live_sync_fixtures::call_ok;
use crate::tests_mutations::{ROOT_ID, setup_local_root};

const CARD: &str = "self_contact_v1_card";

/// Creates the card in a new database, changes it, and returns its writer numbers.
fn card_in_a_new_database(random: u64) -> Vec<u64> {
    let (host, mut state) = setup_local_root();
    host.start_rng_at(random);
    let _ = call_ok(
        &host,
        &mut state,
        "openDocumentSession",
        &json!({
            "localId": CARD,
            "containerId": ROOT_ID,
            "documentKind": "contact",
            "createIfMissing": true,
            "initialFields": { "isSelf": "true" },
            "runtimePeerSeed": RUNTIME_SEED,
            "userId": USER_ID,
        }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "closeDocumentSession",
        &json!({ "localId": CARD }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "openDocumentSession",
        &json!({
            "localId": CARD,
            "runtimePeerSeed": RUNTIME_SEED,
            "userId": USER_ID,
        }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "applyDocumentSessionEdit",
        &json!({ "localId": CARD, "edit": { "kind": "setText", "text": "A nickname" } }),
    );
    let mut storage = HostStoragePort::new(&host);
    let row = get_document(&mut storage, "documents", CARD)
        .unwrap()
        .unwrap();
    let version = decode_version_vector(Some(&row.snapshot_end_version)).unwrap();
    version.keys().copied().collect()
}

#[test]
fn a_contact_card_that_is_created_again_gets_another_number() {
    let before = card_in_a_new_database(11);
    let after = card_in_a_new_database(12);

    let unsalted = derive_record_peer_id(RUNTIME_SEED, Some(USER_ID), CARD, None).unwrap();
    assert!(!before.contains(&unsalted));
    // The edit after the creation goes on under the number of the creation.
    assert_eq!(before.len(), 1);
    assert_eq!(after.len(), 1);
    assert_ne!(before, after);
}
