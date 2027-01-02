#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;
use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_client::repos::container_roles::save_container_role_claim;
use tearleads_client::repos::containers::{get_container, upsert_container};
use tearleads_client::repos::history::list_queued_history_updates;
use tearleads_core::canonical::StringMap;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};

use crate::blobs::PureRustBulkCrypto;
use crate::seed::SeedError;
use crate::seed::container_metadata::{
    CONTAINER_METADATA_APP_KIND, ContainerDisplayTarget, NamedContainerOutcome,
    NamedContainerTarget, create_or_fetch_named_container, ensure_contacts_container_online,
    push_container_metadata_display_name,
};
use crate::seed::deterministic::{
    CONTACTS_CONTAINER_NAME, derive_contacts_system_slot_v2, seed_system_container_id,
};
use crate::seed::runner_online::SeedContinuityOnlineInput;
use crate::seed::tests_idempotency::{
    child_projection_from_create, updated_projection_from_mutation,
};
use crate::seed::tests_metadata_guards::build_meta_doc_projection;
use crate::seed::tests_online_resume::{doc_create_ack, handle_document_sync_ack};
use crate::sync::WriterKeyMap;
use crate::sync::coordinator::SyncLanePorts;
use crate::sync::document_write::DocumentCreateAck;
use crate::sync::mutations::{
    ContainerCreatePlan, ContainerCreateWithMetadataAck, ContainerHeadAck, ContainerMutationAck,
    ContainerMutationKekAck, CreatedContainerResult, build_metadata_document_create_plan,
    rebase_container_writer_projection,
};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response,
};
use crate::sync::tests::sync_container_stale_projection_helpers::{World, folder_in, rekeyed};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, ack_from_mutation_request, authed_mock_client, make_ctx,
    make_root_plan, make_system_folder_plan, make_system_folder_plan_in, signer_keys_for,
    status_resp,
};
use crate::sync::tests::sync_device_chain_tests::{
    DeviceChainFixture, build_device_chain_fixture, pin_fixture_root_identity,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::create::{
    SeededDocCreateOutcome, SeededDocCreateTarget, adopt_taken_system_slot,
    create_seeded_document_with_recovery,
};
use super::tests::{NOW, TestCtxParts, actor_for_enrolled_device, build_test_note};

const ADOPTED_CONTACTS_ID: &str = "ctr-browser-contacts";
const OTHER_SLOT: &str = "sys_v1_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const NOTES_SLOT: &str = "sys_v1_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

struct SlotAdoptionServer {
    fx: DeviceChainFixture,
    dev2: UserActor,
    root_plan: ContainerCreatePlan,
    advanced_root_proj: Value,
    ep1_sk: Vec<u8>,
    root_dsa_sk: Vec<u8>,
    active_slot: String,
    projections: RefCell<BTreeMap<String, Value>>,
    doc_projections: RefCell<BTreeMap<String, Value>>,
    fail_create_stale_once: RefCell<bool>,
    create_calls: RefCell<usize>,
    last_create_parent_hash: RefCell<Option<String>>,
    return_spoofed_lane: RefCell<bool>,
    lane_failure_status: RefCell<Option<u16>>,
}

impl SlotAdoptionServer {
    fn new(rng: &mut TestRng) -> Self {
        let fx = build_device_chain_fixture();
        let dev2 = actor_for_enrolled_device(&fx, rng);
        let root_plan = make_root_plan(rng, "org-1", "ctr-root", &dev2);
        let advanced_root_proj = rekeyed(&root_plan.writer_projection, &dev2);
        let (_, ep1_sk) = ml_kem1024_keygen(&[0x66; 64]).unwrap();
        let (_, root_dsa_sk) = ml_dsa87_keygen(&[0x67; 32]).unwrap();
        let active_slot = derive_contacts_system_slot_v2(&ep1_sk).unwrap();
        let det_id = seed_system_container_id(&root_dsa_sk, "ctr-root", "contacts").unwrap();
        assert_ne!(ADOPTED_CONTACTS_ID, det_id);

        let browser_plan = make_system_folder_plan_in(
            rng,
            &advanced_root_proj,
            ADOPTED_CONTACTS_ID,
            &active_slot,
            &dev2,
        );
        let browser_meta_plan =
            build_metadata_document_create_plan(rng, &browser_plan, &dev2.author, NOW).unwrap();
        let (_, browser_meta_proj) =
            build_meta_doc_projection(&browser_meta_plan.request, &browser_plan.writer_projection);
        let spoofed_plan =
            make_system_folder_plan_in(rng, &advanced_root_proj, "ctr-spoofed", OTHER_SLOT, &dev2);
        let projections = RefCell::new(BTreeMap::from([
            ("ctr-root".to_owned(), root_plan.writer_projection.clone()),
            (
                ADOPTED_CONTACTS_ID.to_owned(),
                browser_plan.writer_projection,
            ),
            ("ctr-spoofed".to_owned(), spoofed_plan.writer_projection),
        ]));
        let doc_projections = RefCell::new(BTreeMap::from([(
            format!("meta-{ADOPTED_CONTACTS_ID}"),
            browser_meta_proj,
        )]));
        Self {
            fx,
            dev2,
            root_plan,
            advanced_root_proj,
            ep1_sk,
            root_dsa_sk,
            active_slot,
            projections,
            doc_projections,
            fail_create_stale_once: RefCell::new(true),
            create_calls: RefCell::new(0),
            last_create_parent_hash: RefCell::new(None),
            return_spoofed_lane: RefCell::new(false),
            lane_failure_status: RefCell::new(None),
        }
    }

    fn handle_http(&self, req: &HttpRequest) -> HttpResponse {
        let chain_path = format!("/auth/device-states/{}", self.fx.user_id);
        if req.url.ends_with(&chain_path) {
            return status_resp(
                200,
                &json!({
                    "head": { "userId": self.fx.user_id, "version": 2, "stateHash": self.fx.hash2 },
                    "links": [self.fx.link1, self.fx.link2],
                }),
            );
        }
        if req.url.ends_with("/containers/writer-projections/query") {
            let body: Value = serde_json::from_slice(&req.body).unwrap();
            let cid = body["containerIds"][0].as_str().unwrap();
            return encode_container_query_response(&[self.projections.borrow().get(cid).unwrap()]);
        }
        if req.url.ends_with("/documents/writer-projections/query") {
            let body: Value = serde_json::from_slice(&req.body).unwrap();
            let did = body["documentIds"][0].as_str().unwrap();
            return encode_document_query_response(self.doc_projections.borrow().get(did).unwrap());
        }
        if req.url.ends_with("/containers/parent-lanes/query") {
            return self.handle_parent_lane_query(req);
        }
        if req.url.ends_with("/containers/with-metadata-document") {
            return self.handle_container_create(req);
        }
        if req.url.ends_with("/sync") && req.url.contains("/documents/") {
            return handle_empty_or_ack_doc_sync(req);
        }
        panic!("unexpected url {}", req.url);
    }

    fn handle_parent_lane_query(&self, req: &HttpRequest) -> HttpResponse {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        let lane_id = body["lanes"][0]["laneId"].as_str().unwrap();
        if let Some(status) = *self.lane_failure_status.borrow() {
            return status_resp(
                200,
                &json!({
                    "results": [{
                        "laneId": lane_id,
                        "failure": {
                            "status": status,
                            "code": "container_access_denied",
                            "error": "lane forbidden",
                        }
                    }]
                }),
            );
        }
        let listed_id = if *self.return_spoofed_lane.borrow() {
            "ctr-spoofed"
        } else {
            ADOPTED_CONTACTS_ID
        };
        status_resp(
            200,
            &json!({
                "results": [{
                    "laneId": lane_id,
                    "page": {
                        "items": [{
                            "id": listed_id,
                            "organizationId": "org-1",
                            "parentId": "ctr-root",
                            "effectiveAccessLevel": "admin",
                            "metadataDocumentId": format!("meta-{listed_id}"),
                            "systemSlot": self.active_slot,
                            "hasChildContainers": false,
                            "metadataUpdateCount": 0,
                            "createdAt": NOW,
                            "updatedAt": NOW,
                        }],
                        "tombstones": [],
                        "hasMore": false,
                        "nextWatermark": Value::Null,
                    }
                }]
            }),
        )
    }

    fn handle_container_create(&self, req: &HttpRequest) -> HttpResponse {
        *self.create_calls.borrow_mut() += 1;
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        *self.last_create_parent_hash.borrow_mut() = body
            .pointer("/container/body/parentManifestHash")
            .and_then(Value::as_str)
            .map(str::to_owned);
        if body.get("systemSlot").and_then(Value::as_str) == Some(self.active_slot.as_str()) {
            return status_resp(
                409,
                &json!({
                    "error": "Container system slot is already taken",
                    "systemSlotTaken": true
                }),
            );
        }
        if *self.fail_create_stale_once.borrow() {
            *self.fail_create_stale_once.borrow_mut() = false;
            self.projections
                .borrow_mut()
                .insert("ctr-root".to_owned(), self.advanced_root_proj.clone());
            return status_resp(
                409,
                &json!({ "code": "container_mutation_state_stale", "error": "parent moved" }),
            );
        }
        let ctr_req = body["container"].clone();
        let cid = ctr_req["event"]["objectId"].as_str().unwrap().to_owned();
        let pid = ctr_req["body"]["parentContainerId"]
            .as_str()
            .unwrap()
            .to_owned();
        let ctr_ack = ack_from_mutation_request(&ctr_req, None, None, Some(&pid), None);
        let parent_proj = self.projections.borrow().get(&pid).unwrap().clone();
        let child_proj = child_projection_from_create(&parent_proj, &ctr_req, &ctr_ack);
        let (mid, mproj) = build_meta_doc_projection(&body["metadataDocument"], &child_proj);
        self.projections.borrow_mut().insert(cid, child_proj);
        self.doc_projections.borrow_mut().insert(mid, mproj);
        status_resp(
            201,
            &json!({
                "container": ctr_ack,
                "metadataDocument": doc_create_ack(&body["metadataDocument"]),
            }),
        )
    }
}

fn handle_empty_or_ack_doc_sync(req: &HttpRequest) -> HttpResponse {
    let body: Value = serde_json::from_slice(&req.body).unwrap();
    if body["outgoingUpdates"].as_array().unwrap().is_empty() {
        let doc_id = req
            .url
            .split("/documents/")
            .nth(1)
            .unwrap()
            .strip_suffix("/sync")
            .unwrap();
        return status_resp(
            200,
            &json!({
                "documentId": doc_id, "commitLsn": "0/1", "commitLsnMode": "tracked",
                "acceptedOutgoingUpdateIds": [], "contentKeyBundles": [],
                "pullPage": {
                    "hasMore": false, "nextCursor": Value::Null,
                    "throughUpdateCount": 0, "throughUpdateId": Value::Null,
                },
                "updates": [],
            }),
        );
    }
    handle_document_sync_ack(req)
}

fn root_manifest_hash(proj: &Value) -> &str {
    proj["path"][0]["manifestHash"].as_str().unwrap()
}

impl SlotAdoptionServer {
    fn open_root_db(
        &self,
        prefix: &str,
        seed: u8,
        pin: bool,
    ) -> (TempTestDir, tearleads_sqlite::NativeSqliteConnection) {
        let dir = TempTestDir::new(prefix);
        let mut db = open_chacha_db(&dir, "test.db", seed);
        if pin {
            pin_fixture_root_identity(&mut db, &self.fx);
        }
        seed_container(&mut db, "ctr-root", "org-1", None, true);
        (dir, db)
    }

    fn seed_input<'a>(
        &'a self,
        root_projection: Value,
        container_projections: BTreeMap<String, Value>,
        mutation_ctx: crate::sync::mutations::ContainerMutationContext<'a>,
        known_keks: StringMap<zeroize::Zeroizing<[u8; 32]>>,
    ) -> SeedContinuityOnlineInput<'a> {
        SeedContinuityOnlineInput {
            organization_id: "org-1",
            signing_private_key: &self.root_dsa_sk,
            epoch1_user_encryption_secret_key: &self.ep1_sk,
            root_id: "ctr-root",
            root_projection,
            container_projections,
            mutation_ctx,
            known_keks,
            existing_grants: Vec::new(),
            reference_date: None,
            owner_self_contact_local_id: None,
            owner_encapsulation_public_key_b64: None,
        }
    }
}

#[test]
fn named_container_retries_stale_409_adopts_verified_system_slot_and_rejects_spoofed_slot() {
    let mut rng = TestRng(61);
    let srv = SlotAdoptionServer::new(&mut rng);
    let (_dir, mut db) = srv.open_root_db("seed-resilience-container-409", 12, true);

    let parts = TestCtxParts::new(&srv.dev2, WriterKeyMap::new());
    let ctx = parts.ctx(&srv.dev2);
    let clock = FixedClock(100_000);
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| srv.handle_http(req));
    let mut client = authed_mock_client(&mut http, &clock);
    let mut held = HeldProjectionCitations::default();
    let mut known_keks = StringMap::from([(
        srv.root_plan.container_key_epoch_id.clone(),
        srv.root_plan.container_kek.clone(),
    )]);

    // A. `container_mutation_state_stale` retries after refetching & warming Device 2,
    // and propagates the refreshed parent projection back through `&mut parent_proj`.
    let mut parent_proj = srv.root_plan.writer_projection.clone();
    {
        let mut lane = SyncLanePorts::new(
            &mut db,
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
            &mut held,
        );
        let advanced_root_hash = root_manifest_hash(&srv.advanced_root_proj);
        assert_ne!(root_manifest_hash(&parent_proj), advanced_root_hash);
        let target = NamedContainerTarget {
            container_id: "ctr-projects",
            system_slot: None,
            display: ContainerDisplayTarget {
                display_name: "Projects",
                icon: None,
            },
        };
        let outcome = create_or_fetch_named_container(
            &mut lane,
            &mut parent_proj,
            &target,
            &ctx,
            &mut known_keks,
        )
        .unwrap();
        assert!(matches!(outcome, NamedContainerOutcome::Created(_)));
        assert_eq!(*srv.create_calls.borrow(), 2);
        assert_eq!(root_manifest_hash(&parent_proj), advanced_root_hash);
    }

    // B. `systemSlotTaken: true` uses newer `container_projections[root_id]` over stale
    // `root_projection`, adopts Device-2-created Contacts container, and confirms it.
    let mut input = srv.seed_input(
        srv.root_plan.writer_projection.clone(),
        BTreeMap::from([("ctr-root".to_owned(), parent_proj)]),
        ctx,
        known_keks,
    );
    let resolved_id = ensure_contacts_container_online(
        &mut db,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &mut held,
        &mut input,
    )
    .unwrap();
    assert_eq!(resolved_id, ADOPTED_CONTACTS_ID);
    assert_eq!(
        srv.last_create_parent_hash.borrow().as_deref(),
        Some(root_manifest_hash(&srv.advanced_root_proj))
    );
    let saved = get_container(&mut db, ADOPTED_CONTACTS_ID)
        .unwrap()
        .unwrap();
    assert_eq!(saved.system_slot.as_deref(), Some(srv.active_slot.as_str()));
    assert_eq!(saved.display_name.as_deref(), Some(CONTACTS_CONTAINER_NAME));

    // C. Security negative control: server lies about `systemSlot` in parent-lane listing.
    let (_dir_spoof, mut db_spoof) = srv.open_root_db("seed-resilience-slot-spoof", 13, true);
    *srv.return_spoofed_lane.borrow_mut() = true;
    let spoof_err = adopt_taken_system_slot(
        &mut db_spoof,
        &mut client,
        &mut held,
        "ctr-root",
        &srv.active_slot,
        &input.mutation_ctx,
    )
    .unwrap_err();
    assert!(
        matches!(spoof_err, SeedError::VerificationFailed(_)),
        "expected VerificationFailed on mismatched signed systemSlot, got {spoof_err:?}"
    );
}

fn make_created_notes_container(
    rng: &mut TestRng,
    alice: &UserActor,
    root_plan: &ContainerCreatePlan,
) -> (CreatedContainerResult, Value) {
    let child_plan = make_system_folder_plan(rng, root_plan, "ctr-notes", NOTES_SLOT, alice);
    let meta_plan =
        build_metadata_document_create_plan(rng, &child_plan, &alice.author, NOW).unwrap();
    let (_, meta_doc_proj) =
        build_meta_doc_projection(&meta_plan.request, &child_plan.writer_projection);
    let created = CreatedContainerResult {
        ack: ContainerCreateWithMetadataAck {
            container: ContainerMutationAck {
                head: ContainerHeadAck {
                    bundle_digest: "b".repeat(64),
                    container_id: "ctr-notes".to_owned(),
                    organization_id: "org-1".to_owned(),
                    parent_id: Some("ctr-root".to_owned()),
                    system_slot: Some(NOTES_SLOT.to_owned()),
                    manifest_epoch: 1,
                    manifest_hash: child_plan.head.manifest_hash.clone(),
                    event_hash: child_plan.head.event_hash.clone(),
                    created_at: NOW.to_owned(),
                    updated_at: NOW.to_owned(),
                },
                container_kek: ContainerMutationKekAck {
                    container_key_epoch: 1,
                    container_key_epoch_id: child_plan.container_key_epoch_id.clone(),
                    key_epoch_hash: "e".repeat(64),
                    keyring_hash: None,
                    key_target_hash: "t".repeat(64),
                    parent_container_key_epoch_id: Some(root_plan.container_key_epoch_id.clone()),
                },
            },
            metadata_document: DocumentCreateAck {
                id: "meta-ctr-notes".to_owned(),
                content_key_epoch: 1,
                bundle_digest: meta_plan.bundle_digest,
                event_hash: meta_plan.event_hash,
                manifest_hash: meta_plan.manifest_hash,
                target_hash: meta_plan.target_hash,
                created_at: NOW.to_owned(),
                accepted_seed_update_id: None,
                seed_commit_lsn: None,
            },
        },
        container_kek: child_plan.container_kek,
        metadata_document_dek: meta_plan.document_dek,
        container_key_epoch_id: child_plan.container_key_epoch_id,
        writer_projection: child_plan.writer_projection,
    };
    (created, meta_doc_proj)
}

#[test]
fn push_container_metadata_display_name_heals_on_409_stale_sync() {
    let dir = TempTestDir::new("seed-resilience-meta-heal");
    let mut db = open_chacha_db(&dir, "meta_heal.db", 14);
    let mut rng = TestRng(71);
    let alice = UserActor::new(&mut rng, "org-1", "u-alice", "dev-1");
    let root_plan = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    seed_container(&mut db, "ctr-root", "org-1", None, true);
    let (created, meta_doc_proj) = make_created_notes_container(&mut rng, &alice, &root_plan);

    let sync_posts = RefCell::new(0_usize);
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        if req.url.ends_with("/documents/writer-projections/query") {
            return encode_document_query_response(&meta_doc_proj);
        }
        if req.url.ends_with("/documents/meta-ctr-notes/sync") {
            let mut n = sync_posts.borrow_mut();
            *n += 1;
            if *n == 1 {
                return status_resp(
                    409,
                    &json!({
                        "code": "document_sync_state_stale",
                        "error": "metadata doc moved concurrently"
                    }),
                );
            }
            return handle_document_sync_ack(req);
        }
        panic!("unexpected url {}", req.url);
    });
    let parts = TestCtxParts::new(&alice, signer_keys_for(&[&alice]));
    let ctx = parts.ctx(&alice);
    let clock = FixedClock(100_000);
    let mut client = authed_mock_client(&mut http, &clock);
    let mut held = HeldProjectionCitations::default();
    let mut known_keks = StringMap::from([
        (root_plan.container_key_epoch_id, root_plan.container_kek),
        (
            created.container_key_epoch_id.clone(),
            created.container_kek.clone(),
        ),
    ]);
    let mut lane = SyncLanePorts::new(
        &mut db,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &mut held,
    );
    push_container_metadata_display_name(
        &mut lane,
        &created,
        ContainerDisplayTarget {
            display_name: "Notes",
            icon: None,
        },
        &ctx,
        &mut known_keks,
    )
    .unwrap();
    assert_eq!(*sync_posts.borrow(), 2);
    let saved = get_container(&mut db, "ctr-notes").unwrap().unwrap();
    assert_eq!(saved.display_name.as_deref(), Some("Notes"));
    assert_eq!(
        list_queued_history_updates(&mut db, CONTAINER_METADATA_APP_KIND, "ctr-notes")
            .unwrap()
            .len(),
        0
    );
}

struct KekRepairMockServer {
    projections: RefCell<BTreeMap<String, Value>>,
    rekey_urls: RefCell<Vec<String>>,
    doc_container_hashes: RefCell<Vec<String>>,
    fail_sub2_once: RefCell<bool>,
}

impl KekRepairMockServer {
    fn handle_http(&self, req: &HttpRequest) -> HttpResponse {
        let body: Value = serde_json::from_slice(&req.body).unwrap();
        if req.url.ends_with("/containers/writer-projections/query") {
            let cid = body["containerIds"][0].as_str().unwrap();
            return encode_container_query_response(&[self.projections.borrow().get(cid).unwrap()]);
        }
        if req.url.ends_with("/rekey") {
            self.rekey_urls.borrow_mut().push(req.url.clone());
            let cid = body["event"]["objectId"].as_str().unwrap().to_owned();
            let prev = self.projections.borrow().get(&cid).unwrap().clone();
            let prev_leaf = prev["path"].as_array().unwrap().last().unwrap();
            let parent_id = prev_leaf["state"]["parentContainerId"].as_str();
            let ack = ack_from_mutation_request(
                &body,
                Some(&prev_leaf["state"]),
                Some(&body["keyring"]),
                parent_id,
                None,
            );
            let next = updated_projection_from_mutation(&prev, None, &body, &ack, false);
            self.projections.borrow_mut().insert(cid, next);
            return status_resp(200, &ack);
        }
        if req.url.ends_with("/documents") {
            let cid = body["body"]["containerId"].as_str().unwrap();
            if cid == "ctr-sub-2" && *self.fail_sub2_once.borrow() {
                *self.fail_sub2_once.borrow_mut() = false;
                return status_resp(
                    409,
                    &json!({
                        "code": "container_ancestor_rekeys_required",
                        "error": "folder KEK behind rotated root"
                    }),
                );
            }
            self.doc_container_hashes.borrow_mut().push(
                body["body"]["containerManifestHash"]
                    .as_str()
                    .unwrap()
                    .to_owned(),
            );
            return status_resp(201, &doc_create_ack(&body));
        }
        panic!("unexpected url {}", req.url);
    }

    fn leaf_manifest_hash(&self, cid: &str) -> String {
        self.projections.borrow()[cid]["path"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()["manifestHash"]
            .as_str()
            .unwrap()
            .to_owned()
    }
}

#[test]
fn create_seeded_document_repairs_stale_folder_kek_before_post_and_after_ancestor_409() {
    let mut world = World::up_to_date();
    let mut rng = TestRng(81);
    let sub1_fresh = folder_in(&mut rng, &world.shared, "ctr-sub-1", &world.alice);
    let sub1_outdated = rebase_container_writer_projection(&sub1_fresh, &world.current).unwrap();
    let sub2_fresh = folder_in(&mut rng, &world.shared, "ctr-sub-2", &world.alice);
    let sub2_outdated = rebase_container_writer_projection(&sub2_fresh, &world.current).unwrap();

    let srv = KekRepairMockServer {
        projections: RefCell::new(BTreeMap::from([
            ("ctr-root".to_owned(), world.current.clone()),
            ("ctr-sub-1".to_owned(), sub1_outdated.clone()),
            ("ctr-sub-2".to_owned(), sub2_outdated),
        ])),
        rekey_urls: RefCell::new(Vec::new()),
        doc_container_hashes: RefCell::new(Vec::new()),
        fail_sub2_once: RefCell::new(true),
    };
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| srv.handle_http(req));
    let keys = world.alice.caller_keys();
    let targets = StringMap::from([("alice".to_owned(), world.alice.target.clone())]);
    let groups = StringMap::new();
    let signers = signer_keys_for(&[&world.alice]);
    let ctx = make_ctx(&world.alice, &keys, &targets, &groups, &signers);
    let clock = FixedClock(100_000);
    let mut client = authed_mock_client(&mut http, &clock);
    let mut held = HeldProjectionCitations::default();
    let mut known_keks = StringMap::new();
    let built1 = build_test_note("local-k1", "note-k1", "Plan KEK repair", &world.alice);
    let built2 = build_test_note("local-k2", "note-k2", "409 ancestor repair", &world.alice);
    let mut lane = SyncLanePorts::new(
        &mut world.db,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &mut held,
    );

    // 1. Plan-build `ContainerKekRepairRequired` triggers `/rekey` and wraps against rotated head.
    let out1 = create_seeded_document_with_recovery(
        &mut lane,
        "ctr-sub-1",
        sub1_outdated,
        &SeededDocCreateTarget {
            local_id: "local-k1",
            document_id: "doc-k1",
            built: &built1,
            timestamp_iso: NOW,
        },
        &ctx,
        &mut known_keks,
        &mut None,
    )
    .unwrap();
    assert!(matches!(out1, SeededDocCreateOutcome::Created { .. }));
    assert_eq!(
        srv.doc_container_hashes.borrow()[0],
        srv.leaf_manifest_hash("ctr-sub-1")
    );

    // 2. `409 container_ancestor_rekeys_required` refetches stale folder, rekeys, and succeeds.
    let out2 = create_seeded_document_with_recovery(
        &mut lane,
        "ctr-sub-2",
        sub2_fresh,
        &SeededDocCreateTarget {
            local_id: "local-k2",
            document_id: "doc-k2",
            built: &built2,
            timestamp_iso: NOW,
        },
        &ctx,
        &mut known_keks,
        &mut None,
    )
    .unwrap();
    assert!(matches!(out2, SeededDocCreateOutcome::Created { .. }));
    assert_eq!(
        srv.doc_container_hashes.borrow()[1],
        srv.leaf_manifest_hash("ctr-sub-2")
    );
    assert_eq!(
        srv.rekey_urls.borrow().as_slice(),
        [
            "https://api.tearleads.test/containers/ctr-sub-1/rekey",
            "https://api.tearleads.test/containers/ctr-sub-2/rekey",
        ]
    );
}

#[test]
fn adopt_system_slot_propagates_lane_failure_and_prefers_confirmed() {
    let mut rng = TestRng(91);
    let srv = SlotAdoptionServer::new(&mut rng);
    let parts = TestCtxParts::new(&srv.dev2, WriterKeyMap::new());
    let ctx = parts.ctx(&srv.dev2);
    let clock = FixedClock(100_000);
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| srv.handle_http(req));
    let mut client = authed_mock_client(&mut http, &clock);
    let mut held = HeldProjectionCitations::default();

    // 1. Parent-lane failure surfaces HTTP status + code instead of "no matching container".
    let (_dir_fail, mut db_fail) = srv.open_root_db("seed-slot-lane-fail", 31, false);
    *srv.lane_failure_status.borrow_mut() = Some(403);
    let err = adopt_taken_system_slot(
        &mut db_fail,
        &mut client,
        &mut held,
        "ctr-root",
        &srv.active_slot,
        &ctx,
    )
    .unwrap_err();
    assert!(
        matches!(
            err,
            SeedError::Sync(crate::sync::SyncError::HttpStatus(ref h))
                if h.status == 403 && h.code.as_deref() == Some("container_access_denied")
        ),
        "expected HTTP 403 container_access_denied, got {err:?}"
    );
    *srv.lane_failure_status.borrow_mut() = None;

    // 2. Confirmed `system_slot` takes priority over an earlier-sorting unverified role claim.
    let (_dir_prio, mut db_prio) = srv.open_root_db("seed-slot-confirmed-prio", 32, true);
    seed_container(
        &mut db_prio,
        "ctr-aaa-spoof",
        "org-1",
        Some("ctr-root"),
        false,
    );
    save_container_role_claim(&mut db_prio, "ctr-aaa-spoof", Some(&srv.active_slot)).unwrap();
    seed_container(
        &mut db_prio,
        ADOPTED_CONTACTS_ID,
        "org-1",
        Some("ctr-root"),
        false,
    );
    let mut confirmed = get_container(&mut db_prio, ADOPTED_CONTACTS_ID)
        .unwrap()
        .unwrap();
    confirmed.system_slot = Some(srv.active_slot.clone());
    upsert_container(&mut db_prio, &confirmed).unwrap();
    *srv.return_spoofed_lane.borrow_mut() = true;
    let adopted = adopt_taken_system_slot(
        &mut db_prio,
        &mut client,
        &mut held,
        "ctr-root",
        &srv.active_slot,
        &ctx,
    )
    .unwrap();
    assert_eq!(adopted.0, ADOPTED_CONTACTS_ID);
    *srv.return_spoofed_lane.borrow_mut() = false;
}
