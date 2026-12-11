//! Scenarios 3 & 5 for the live-API parity suite:
//! - Multi-device CRDT document sync, `409` conflict/rekey recovery & WS invalidation
//! - Document purge proof submission, verification, and terminal refusal

#![allow(clippy::unwrap_used, clippy::expect_used, unreachable_pub)]

use std::time::Duration;

use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::documents::{
    DocumentSyncFailure, get_document, get_document_projection,
};
use tearleads_engine::crdt::create_document_with_peer_id;
use tearleads_engine::crdt::document_shape::{initialize_document_kind, set_document_text};
use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_engine::sync::mutations::ContainerShareRecipient;
use tearleads_engine::sync::mutations::workflows::{create_container, share_container};

use super::harness::{APP_KIND, LiveClient, NOW_ISO, ProvisionData};

pub fn create_shared_folder(alice: &mut LiveClient, bob_id: &str, root_cid: &str) -> String {
    let root_proj = {
        let mut client = alice
            .engine
            .http_client(&mut alice.http, &alice.clock)
            .unwrap();
        alice
            .executor
            .verify_and_unwrap_container(
                alice.store.db_mut(),
                &mut client,
                &alice.crypto,
                alice.engine.held_citations_mut(),
                root_cid,
                false,
                NOW_ISO,
            )
            .expect("verify Alice root container")
    };
    let created = {
        let mut client = alice
            .engine
            .http_client(&mut alice.http, &alice.clock)
            .unwrap();
        let ctx = alice.executor.mutation_context(NOW_ISO);
        let mut known = alice.executor.known_container_keks().clone();
        let res = create_container(
            alice.store.db_mut(),
            &mut client,
            &alice.crypto,
            &mut alice.rng,
            alice.engine.held_citations_mut(),
            root_proj.projection,
            None,
            None,
            None,
            &[],
            &ctx,
            &mut known,
        )
        .expect("create shared folder");
        *alice.executor.known_container_keks_mut() = known;
        res
    };
    let folder_id = created.ack.container.container_id.clone();
    let bob_target = alice
        .executor
        .mutation_context(NOW_ISO)
        .user_targets
        .get(bob_id)
        .cloned()
        .expect("Bob target registered");
    {
        let mut client = alice
            .engine
            .http_client(&mut alice.http, &alice.clock)
            .unwrap();
        let ctx = alice.executor.mutation_context(NOW_ISO);
        let mut known = alice.executor.known_container_keks().clone();
        let _share_ack = share_container(
            alice.store.db_mut(),
            &mut client,
            &alice.crypto,
            &mut alice.rng,
            alice.engine.held_citations_mut(),
            &folder_id,
            created.writer_projection,
            &ContainerShareRecipient::User {
                target: &bob_target,
                access_level: "write",
            },
            None,
            &ctx,
            &mut known,
        )
        .expect("share folder with Bob");
        *alice.executor.known_container_keks_mut() = known;
    }
    folder_id
}

pub fn run_multi_device_crdt_and_conflict_scenario(provision: &ProvisionData) {
    let mut alice1 = LiveClient::boot(
        "s3-alice1",
        provision,
        &provision.alice,
        0,
        &provision.alice.organization_id,
        1001,
    );
    let mut alice2 = LiveClient::boot(
        "s3-alice2",
        provision,
        &provision.alice,
        1,
        &provision.alice.organization_id,
        1002,
    );
    let mut bob = LiveClient::boot(
        "s3-bob",
        provision,
        &provision.bob,
        0,
        &provision.alice.organization_id,
        2001,
    );

    alice1.connect_realtime_and_crawl();
    alice2.connect_realtime_and_crawl();
    bob.connect_realtime_and_crawl();

    let folder_id = create_shared_folder(
        &mut alice1,
        &provision.bob.user_id,
        &provision.alice.root_container_id,
    );

    let bob_share_fx = bob.poll_ws_until(Duration::from_secs(5), |fx, _| fx.crawl_root_lane);
    assert!(bob_share_fx.crawl_root_lane);
    bob.drain_sync();

    let initial_doc = create_document_with_peer_id(alice1.executor.peer_id()).unwrap();
    initialize_document_kind(&initial_doc, "note").unwrap();
    set_document_text(
        &initial_doc,
        "Parity Seed Title\nInitial body from Alice Device 1",
    )
    .unwrap();
    let local_id_a1 = format!("local-a1-{}", random_uuid_v4(&mut alice1.rng).unwrap());
    let created = {
        let mut client = alice1
            .engine
            .http_client(&mut alice1.http, &alice1.clock)
            .unwrap();
        alice1
            .executor
            .create_document(
                alice1.store.db_mut(),
                &mut client,
                &mut alice1.rng,
                alice1.engine.held_citations_mut(),
                APP_KIND,
                &local_id_a1,
                &folder_id,
                Some(&initial_doc),
                NOW_ISO,
            )
            .expect("Alice Device 1 create_document")
    };
    let doc_id = created.ack.id.clone();
    alice1
        .engine
        .request_document_sync(local_id_a1.clone(), doc_id.clone());
    alice1.drain_sync();
    assert!(alice1.executor.stats().document_syncs_run >= 1);

    alice2
        .engine
        .request_container_crawl(Some(provision.alice.root_container_id.clone()));
    alice2.engine.request_document_lane_crawl(folder_id.clone());
    alice2.drain_sync();
    let local_id_a2 = alice2.find_local_id(&doc_id);
    assert_eq!(
        alice2.read_note_text_and_title(&local_id_a2).1,
        "Parity Seed Title"
    );

    bob.engine.request_document_lane_crawl(folder_id);
    bob.drain_sync();
    let local_id_bob = bob.find_local_id(&doc_id);
    assert_eq!(
        bob.read_note_text_and_title(&local_id_bob).1,
        "Parity Seed Title"
    );

    let bob_update_id = bob.queue_note_edit(
        &local_id_bob,
        &doc_id,
        "Parity Seed Title\nInitial line from Alice Device 1\n[BETA-BOB]",
        None,
    );
    bob.drain_sync();

    let ws_fx = alice2.poll_ws_until(Duration::from_secs(5), |fx, _| {
        fx.sync_document_ids.contains(&doc_id)
    });
    assert!(ws_fx.sync_document_ids.contains(&doc_id));
    alice2.drain_sync();

    let _colliding_uid = alice1.queue_note_edit(
        &local_id_a1,
        &doc_id,
        "Parity Seed Title\nInitial line from Alice Device 1\n[ALPHA-ALICE]",
        Some(bob_update_id),
    );
    alice1.drain_sync();
    assert!(
        alice1.executor.stats().rekey_retries_run >= 1,
        "expected DefaultSyncLaneExecutor to recover from real 409 update_id_conflict via rekey retry"
    );

    alice2
        .engine
        .request_document_sync(local_id_a2.clone(), doc_id.clone());
    alice2.drain_sync();
    bob.engine
        .request_document_sync(local_id_bob.clone(), doc_id.clone());
    bob.drain_sync();
    alice1
        .engine
        .request_document_sync(local_id_a1.clone(), doc_id);
    alice1.drain_sync();

    let v_a1 = alice1.reconstruct_doc(&local_id_a1).get_deep_value();
    let v_a2 = alice2.reconstruct_doc(&local_id_a2).get_deep_value();
    let v_bob = bob.reconstruct_doc(&local_id_bob).get_deep_value();
    assert_eq!(
        v_a1, v_a2,
        "Alice Device 1 & Device 2 CRDT deep value diverged"
    );
    assert_eq!(v_a1, v_bob, "Alice Device 1 & Bob CRDT deep value diverged");

    let (text_a1, title_a1) = alice1.read_note_text_and_title(&local_id_a1);
    let (text_a2, title_a2) = alice2.read_note_text_and_title(&local_id_a2);
    let (text_bob, title_bob) = bob.read_note_text_and_title(&local_id_bob);
    assert_eq!(text_a1, text_a2);
    assert_eq!(text_a1, text_bob);
    assert!(
        text_a1.contains("[BETA-BOB]"),
        "missing Bob edit in: {text_a1:?}"
    );
    assert!(
        text_a1.contains("[ALPHA-ALICE]"),
        "missing Alice edit in: {text_a1:?}"
    );
    assert_eq!(title_a1, title_a2);
    assert_eq!(title_a1, title_bob);
    assert_eq!(title_a1, "Parity Seed Title");
}

pub fn run_document_purge_proof_scenario(provision: &ProvisionData) {
    let mut alice = LiveClient::boot(
        "s5-alice",
        provision,
        &provision.alice,
        0,
        &provision.alice.organization_id,
        5001,
    );
    let mut bob = LiveClient::boot(
        "s5-bob",
        provision,
        &provision.bob,
        0,
        &provision.alice.organization_id,
        6001,
    );
    alice.connect_realtime_and_crawl();
    bob.connect_realtime_and_crawl();

    let folder_id = create_shared_folder(
        &mut alice,
        &provision.bob.user_id,
        &provision.alice.root_container_id,
    );
    let folder_proj_bob = {
        let mut client = bob.engine.http_client(&mut bob.http, &bob.clock).unwrap();
        bob.executor
            .verify_and_unwrap_container(
                bob.store.db_mut(),
                &mut client,
                &bob.crypto,
                bob.engine.held_citations_mut(),
                &folder_id,
                false,
                NOW_ISO,
            )
            .expect("Bob verifies shared folder before purge")
    };

    let doc = create_document_with_peer_id(alice.executor.peer_id()).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    set_document_text(&doc, "Ephemeral Note To Purge").unwrap();
    let local_id_alice = format!("local-purge-{}", random_uuid_v4(&mut alice.rng).unwrap());
    let created = {
        let mut client = alice
            .engine
            .http_client(&mut alice.http, &alice.clock)
            .unwrap();
        alice
            .executor
            .create_document(
                alice.store.db_mut(),
                &mut client,
                &mut alice.rng,
                alice.engine.held_citations_mut(),
                APP_KIND,
                &local_id_alice,
                &folder_id,
                Some(&doc),
                NOW_ISO,
            )
            .expect("create doc to purge")
    };
    let doc_id = created.ack.id.clone();
    alice
        .engine
        .request_document_sync(local_id_alice, doc_id.clone());
    alice.drain_sync();

    bob.engine.request_container_crawl(None);
    bob.engine.request_document_lane_crawl(folder_id);
    bob.drain_sync();
    let local_id_bob = bob.find_local_id(&doc_id);
    assert_eq!(
        bob.read_note_text_and_title(&local_id_bob).1,
        "Ephemeral Note To Purge"
    );

    let alice_purge = {
        let mut client = alice
            .engine
            .http_client(&mut alice.http, &alice.clock)
            .unwrap();
        alice
            .executor
            .purge_document(
                alice.store.db_mut(),
                &mut client,
                &mut alice.rng,
                alice.engine.held_citations_mut(),
                APP_KIND,
                &doc_id,
                NOW_ISO,
            )
            .expect("Alice POST /documents/{id}/purge")
    };

    let bob_purge = {
        let mut client = bob.engine.http_client(&mut bob.http, &bob.clock).unwrap();
        bob.executor
            .fetch_and_verify_purge_proof(
                bob.store.db_mut(),
                &mut client,
                APP_KIND,
                &doc_id,
                &provision.alice.organization_id,
                &folder_proj_bob.projection,
                None,
                NOW_ISO,
            )
            .expect("Bob GET /documents/{id}/purge & verify")
    };
    assert_eq!(
        bob_purge.purge_checkpoint.purge_event_hash,
        alice_purge.purge_checkpoint.purge_event_hash
    );
    assert!(
        get_document_purge_checkpoint(bob.store.db_mut(), &doc_id)
            .unwrap()
            .is_some()
    );
    assert!(
        get_document_projection(bob.store.db_mut(), &local_id_bob)
            .unwrap()
            .is_none(),
        "local projection must be deleted after verified purge"
    );
    let doc_row = get_document(bob.store.db_mut(), APP_KIND, &local_id_bob)
        .unwrap()
        .unwrap();
    assert!(matches!(
        doc_row.sync_failure,
        DocumentSyncFailure::RemotelyPurged { .. }
    ));

    let mut client = bob.engine.http_client(&mut bob.http, &bob.clock).unwrap();
    let refused = <tearleads_engine::sync::executor::DefaultSyncLaneExecutor as tearleads_engine::sync::coordinator::SyncLaneExecutor<
        tearleads_sqlite::NativeSqliteConnection,
        tearleads_host::http_port::NativeHttpPort,
        tearleads_host::account_store::AccountBlobStore,
        tearleads_engine::blobs::PureRustBulkCrypto,
        tearleads_host::clock_rng::NativeClock,
        tearleads_host::clock_rng::NativeRng,
    >>::sync_document(
        &mut bob.executor,
        bob.store.db_mut(),
        &mut client,
        &bob.crypto,
        &mut bob.rng,
        bob.engine.held_citations_mut(),
        APP_KIND,
        &local_id_bob,
        &doc_id,
        NOW_ISO,
    );
    assert!(refused.is_err());
}
