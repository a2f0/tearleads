//! Lost push-acknowledgement attribution parity test: verifies that when a
//! push commits on the server and its HTTP ack is lost, subsequent local edits
//! do NOT coalesce the already-transmitted update under a fresh UUID, so `409`
//! recovery preserves its original `(update_id, signed_at, server_created_at)`
//! with exact parity against `verifyHistory` and other devices.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::document_attribution::list_document_verified_attribution;
use tearleads_client::repos::history::{
    HistoryUpdateState, list_push_attempted_history_update_ids, list_queued_history_updates,
};

use crate::AppWorld;
use crate::app_device::APP_KIND;
use crate::app_mutation_tests::{BOB_LAPTOP, note_text};
use crate::app_scenario_fixture::{LAPTOP, PHONE};
use crate::attribution_parity_tests::{assert_all_devices_match_verify_history, device_signer_id};
use crate::error::SimError;

pub(crate) struct SharedNoteWorld {
    pub(crate) world: AppWorld,
    pub(crate) bob_uid: String,
    pub(crate) note_local: String,
    pub(crate) doc_id: String,
    pub(crate) alice_laptop_did: String,
}

pub(crate) fn setup_shared_note_world(
    seed: u64,
    folder_name: &str,
    initial_text: &str,
) -> Result<SharedNoteWorld, SimError> {
    let mut world = AppWorld::new(seed, &[LAPTOP, PHONE])?;
    let alice_root = world.root_folder_id()?;
    let alice_laptop_did = device_signer_id(world.device(LAPTOP)?)?;
    let bob_uid = world.add_member_user(&[BOB_LAPTOP])?;
    world.start_all()?;
    let folder = world
        .device(LAPTOP)?
        .create_folder(&alice_root, folder_name)?;
    world.settle()?;
    let note_local = world.device(LAPTOP)?.create_note(&folder, initial_text)?;
    world.settle()?;
    let doc_id = world
        .device(LAPTOP)?
        .server_document_id(&note_local)?
        .expect("doc id");
    world
        .device(LAPTOP)?
        .share_folder(&folder, &bob_uid, "write")?;
    world.settle()?;
    assert_eq!(note_text(&mut world, BOB_LAPTOP, &doc_id), initial_text);
    Ok(SharedNoteWorld {
        world,
        bob_uid,
        note_local,
        doc_id,
        alice_laptop_did,
    })
}

#[test]
fn lost_push_ack_followed_by_new_edit_preserves_earliest_accepted_attribution_parity()
-> Result<(), SimError> {
    let SharedNoteWorld {
        mut world,
        note_local,
        doc_id,
        ..
    } = setup_shared_note_world(0xA771_0003, "LostAck", "Genesis")?;

    // Advance clock before edit 1 so its server timestamp is distinct from genesis.
    world.clock.advance(10_000);
    world
        .server()?
        .faults
        .drop_doc_sync_response_after_commit
        .insert(LAPTOP.to_owned(), 1);

    // Edit 1 is queued locally as `u1`, transmitted, committed on the server,
    // and its HTTP 200 ack is dropped (503).
    world
        .device(LAPTOP)?
        .write_text_without_step(&note_local, "Genesis\nFirst edit")?;
    let u1_id = {
        let queued =
            list_queued_history_updates(world.device(LAPTOP)?.database()?, APP_KIND, &note_local)?;
        assert_eq!(queued.len(), 1);
        match &queued[0].state {
            HistoryUpdateState::QueuedLocal { update_id, .. } => update_id.clone(),
            other => panic!("expected QueuedLocal, got {other:?}"),
        }
    };

    // Pause LAPTOP after sending the push and receiving the injected 503.
    world.device(LAPTOP)?.step()?;
    world.deliver_until_sent(LAPTOP, "POST /documents/:documentId/sync")?;
    let _ = world.device(LAPTOP)?.deliver_pending_http()?;
    world.device(LAPTOP)?.go_offline()?;

    // Confirm server committed `u1`, while `u1` remains queued & marked `push_attempted` on LAPTOP.
    let (u1_signed_at, u1_created_at) = {
        let srv = world.server()?;
        let doc = srv.documents.get(&doc_id).expect("server doc");
        assert_eq!(doc.updates.len(), 2, "server must have genesis + u1");
        assert_eq!(doc.updates[1].update_id, u1_id);
        let wire = &doc.updates[1].wire_json;
        (
            wire["writeHeader"]["signedAt"].as_str().unwrap().to_owned(),
            wire["createdAt"].as_str().unwrap().to_owned(),
        )
    };
    {
        let db = world.device(LAPTOP)?.database()?;
        let attempted = list_push_attempted_history_update_ids(db, APP_KIND, &note_local)?;
        assert!(
            attempted.contains(u1_id.as_str()),
            "u1 must remain durably marked push_attempted after lost ack"
        );
    }

    // Advance wall clock by 60 seconds and author edit 2 BEFORE resyncing.
    world.clock.advance(60_000);
    world
        .device(LAPTOP)?
        .write_text_without_step(&note_local, "Genesis\nFirst edit\nSecond edit")?;
    {
        let queued =
            list_queued_history_updates(world.device(LAPTOP)?.database()?, APP_KIND, &note_local)?;
        assert_eq!(queued.len(), 2, "u1 and edit 2 must both be queued");
    }

    // Bring LAPTOP back online and settle all devices.
    world.device(LAPTOP)?.go_online()?;
    world.device(LAPTOP)?.sync_now()?;
    world.settle()?;
    assert_lost_ack_parity(
        &mut world,
        &note_local,
        &doc_id,
        &u1_id,
        &u1_signed_at,
        &u1_created_at,
    )
}

fn assert_lost_ack_parity(
    world: &mut AppWorld,
    note_local: &str,
    doc_id: &str,
    u1_id: &str,
    u1_signed_at: &str,
    u1_created_at: &str,
) -> Result<(), SimError> {
    assert_eq!(
        note_text(world, BOB_LAPTOP, doc_id),
        "Genesis\nFirst edit\nSecond edit"
    );
    assert_eq!(
        note_text(world, PHONE, doc_id),
        "Genesis\nFirst edit\nSecond edit"
    );

    let (u2_id, u2_created_at) = {
        let srv = world.server()?;
        let doc = srv.documents.get(doc_id).expect("server doc");
        assert_eq!(doc.updates.len(), 3, "server must have genesis + u1 + u2");
        assert_eq!(doc.updates[1].update_id, u1_id);
        let u2 = &doc.updates[2];
        let u2_created = u2.wire_json["createdAt"].as_str().unwrap().to_owned();
        assert!(
            u2_created.as_str() > u1_created_at,
            "u2 createdAt {u2_created} must be strictly later than u1 {u1_created_at}"
        );
        (u2.update_id.clone(), u2_created)
    };

    let laptop_ledger = list_document_verified_attribution(
        world.device(LAPTOP)?.database()?,
        APP_KIND,
        note_local,
    )?;
    assert_eq!(laptop_ledger.len(), 3);
    let u1_span = laptop_ledger
        .iter()
        .find(|s| s.update_id == u1_id)
        .expect("LAPTOP ledger must retain original u1 span");
    assert_eq!(u1_span.signed_at, u1_signed_at);
    assert_eq!(u1_span.server_created_at, u1_created_at);
    let u2_span = laptop_ledger
        .iter()
        .find(|s| s.update_id == u2_id)
        .expect("LAPTOP ledger must credit u2 span");
    assert_eq!(u2_span.server_created_at, u2_created_at);

    assert_all_devices_match_verify_history(world, note_local, doc_id, 3)
}
