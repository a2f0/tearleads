//! Scenarios 3 & 5 for the live-API parity suite:
//! - Multi-device CRDT document sync, `409` conflict/rekey recovery & WS invalidation
//! - Document purge proof submission, verification, and terminal refusal

#![allow(clippy::unwrap_used, clippy::expect_used, unreachable_pub)]

use std::time::Duration;

use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::{
    DocumentSyncFailure, get_document, get_document_projection,
};
use tearleads_engine::crdt::create_document_with_peer_id;
use tearleads_engine::crdt::document_shape::{initialize_document_kind, set_document_text};
use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_engine::sync::executor::VerifiedContainerProjection;
use tearleads_engine::sync::mutations::ContainerShareRecipient;
use tearleads_engine::sync::mutations::workflows::{
    CreatedContainerResult, create_container, share_container,
};
use tearleads_engine::sync::purge_placement::{DocumentPurgeOutcome, ExpectedPurgePlacement};

use super::harness::{APP_KIND, LiveClient, NOW_ISO, ProvisionData};

impl LiveClient {
    pub fn verify_container_projection(
        &mut self,
        container_id: &str,
    ) -> VerifiedContainerProjection {
        let mut client = self
            .engine
            .http_client(&mut self.http, &self.clock)
            .unwrap();
        self.executor
            .verify_and_unwrap_container(
                self.store.db_mut(),
                &mut client,
                &self.crypto,
                self.engine.held_citations_mut(),
                tearleads_engine::sync::ContainerUnwrapRequest::new(container_id, &NOW_ISO),
            )
            .expect("verify container projection")
    }

    pub fn create_child_container(
        &mut self,
        parent_projection: serde_json::Value,
    ) -> CreatedContainerResult {
        let mut client = self
            .engine
            .http_client(&mut self.http, &self.clock)
            .unwrap();
        let ctx = self.executor.mutation_context(&NOW_ISO);
        let mut known = self.executor.known_container_keks().clone();
        let mut lane = tearleads_engine::sync::mutations::SyncLanePorts::new(
            self.store.db_mut(),
            &mut client,
            &self.crypto,
            &mut self.rng,
            self.engine.held_citations_mut(),
        );
        let res = create_container(
            &mut lane,
            parent_projection,
            &tearleads_engine::sync::mutations::CreateContainerSpec::default(),
            &ctx,
            &mut known,
        )
        .expect("create child container");
        *self.executor.known_container_keks_mut() = known;
        res
    }

    pub fn share_container_with_user(
        &mut self,
        container_id: &str,
        projection: serde_json::Value,
        target_user_id: &str,
        access_level: &str,
    ) {
        let target = self
            .executor
            .mutation_context(&NOW_ISO)
            .user_targets
            .get(target_user_id)
            .cloned()
            .expect("target user registered");
        let mut client = self
            .engine
            .http_client(&mut self.http, &self.clock)
            .unwrap();
        let ctx = self.executor.mutation_context(&NOW_ISO);
        let mut known = self.executor.known_container_keks().clone();
        let mut lane = tearleads_engine::sync::mutations::SyncLanePorts::new(
            self.store.db_mut(),
            &mut client,
            &self.crypto,
            &mut self.rng,
            self.engine.held_citations_mut(),
        );
        let _ = share_container(
            &mut lane,
            container_id,
            projection,
            &ContainerShareRecipient::User {
                target: &target,
                access_level,
            },
            None,
            &ctx,
            &mut known,
        )
        .expect("share container with user");
        *self.executor.known_container_keks_mut() = known;
    }

    pub fn create_synced_note(
        &mut self,
        container_id: &str,
        local_prefix: &str,
        text: &str,
    ) -> (String, String) {
        let doc = create_document_with_peer_id(self.executor.peer_id()).unwrap();
        initialize_document_kind(&doc, "note").unwrap();
        set_document_text(&doc, text).unwrap();
        let local_id = format!("{local_prefix}-{}", random_uuid_v4(&mut self.rng).unwrap());
        let created = {
            let mut client = self
                .engine
                .http_client(&mut self.http, &self.clock)
                .unwrap();
            self.executor
                .create_document(
                    self.store.db_mut(),
                    &mut client,
                    &mut self.rng,
                    self.engine.held_citations_mut(),
                    tearleads_engine::sync::CreateDocumentInContainerInput {
                        app_kind: APP_KIND,
                        local_id: &local_id,
                        container_id,
                        initial_doc: Some(&doc),
                        now_iso: &NOW_ISO,
                    },
                )
                .expect("create_document")
        };
        let doc_id = created.ack.id;
        self.engine
            .request_document_sync(local_id.clone(), doc_id.clone());
        self.drain_sync();
        (local_id, doc_id)
    }
}

pub fn create_shared_folder(alice: &mut LiveClient, bob_id: &str, root_cid: &str) -> String {
    let root_proj = alice.verify_container_projection(root_cid);
    let created = alice.create_child_container(root_proj.projection);
    let folder_id = created.ack.container.head.container_id.clone();
    alice.share_container_with_user(&folder_id, created.writer_projection, bob_id, "write");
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
    // It is listed although he never asked for it.
    assert!(
        get_container(bob.store.db_mut(), &folder_id)
            .unwrap()
            .is_some()
    );

    let (local_id_a1, doc_id) = alice1.create_synced_note(
        &folder_id,
        "local-a1",
        "Parity Seed Title\nInitial body from Alice Device 1",
    );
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
    let folder_proj_bob = bob.verify_container_projection(&folder_id);

    let (local_id_alice, doc_id) =
        alice.create_synced_note(&folder_id, "local-purge", "Ephemeral Note To Purge");

    bob.engine.request_container_crawl(None);
    bob.engine.request_document_lane_crawl(folder_id);
    bob.drain_sync();
    let local_id_bob = bob.find_local_id(&doc_id);
    assert_eq!(
        bob.read_note_text_and_title(&local_id_bob).1,
        "Ephemeral Note To Purge"
    );

    let alice_purge = {
        let expected =
            ExpectedPurgePlacement::document(alice.store.db_mut(), &local_id_alice, &doc_id)
                .unwrap();
        let mut client = alice
            .engine
            .http_client(&mut alice.http, &alice.clock)
            .unwrap();
        let outcome = alice
            .executor
            .purge_document(
                alice.store.db_mut(),
                &mut client,
                &mut alice.rng,
                alice.engine.held_citations_mut(),
                tearleads_engine::sync::coordinator::DocumentSyncTarget::new(
                    APP_KIND,
                    &local_id_alice,
                    &doc_id,
                    &NOW_ISO,
                ),
                &expected,
            )
            .expect("Alice POST /documents/{id}/purge");
        let DocumentPurgeOutcome::Purged(committed) = outcome else {
            panic!("the document is still where Alice selected it");
        };
        committed
    };

    let bob_purge = {
        let mut client = bob.engine.http_client(&mut bob.http, &bob.clock).unwrap();
        bob.executor
            .fetch_and_verify_purge_proof(
                bob.store.db_mut(),
                &mut client,
                &tearleads_engine::sync::FetchPurgeProofSpec {
                    app_kind: APP_KIND,
                    document_id: &doc_id,
                    organization_id: &provision.alice.organization_id,
                    verified_container_projection:
                        tearleads_engine::sync::executor::VerifiedContainerProjectionRef::from_verified(
                            &folder_proj_bob.projection,
                        ),
                    checkpoint_manifest_hash: None,
                    now_iso: &NOW_ISO,
                },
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
        tearleads_engine::sync::coordinator::SyncLanePorts {
            storage: bob.store.db_mut(),
            client: &mut client,
            crypto: &bob.crypto,
            rng: &mut bob.rng,
            held_citations: bob.engine.held_citations_mut(),
        },
        tearleads_engine::sync::coordinator::DocumentSyncTarget {
            app_kind: APP_KIND,
            local_id: &local_id_bob,
            document_id: tearleads_engine::sync::ids::DocumentId::new(&doc_id),
            now_iso: &NOW_ISO,
        },
    );
    assert!(refused.is_err());
}
