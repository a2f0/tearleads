#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;
use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_client::ports::HttpRequest;
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use zeroize::Zeroizing;

use crate::blobs::PureRustBulkCrypto;
use crate::seed::SeedError;
use crate::seed::container_metadata_pull::{DocPullTarget, pull_and_apply_verified_doc_pages};
use crate::seed::document_builder::{
    BuiltSeedDocument, SeedDocumentBuildInput, build_seeded_document_create_plan,
    build_seeded_loro_document,
};
use crate::seed::documents::SeedDocument;
use crate::seed::held_containers::current_container_projection;
use crate::seed::runner_online_purge::{
    PurgedSeedDocTarget, verify_and_pin_purged_online_document,
};
use crate::seed::tests_metadata_guards::build_meta_doc_projection;
use crate::seed::tests_online_race_harness::{
    build_forged_founding_update, build_valid_purge_proof,
};
use crate::seed::tests_online_resume::doc_create_ack;
use crate::sync::coordinator::SyncLanePorts;
use crate::sync::document_sync_wire::parse_document_sync_response;
use crate::sync::error::HttpStatusError;
use crate::sync::mutations::{
    ContainerMutationAuthor, UserEncryptionTarget, VerifiedWriterProjection,
    is_missing_projection_signer,
};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response,
};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, UserActor, authed_mock_client, make_ctx, make_root_plan, signer_keys_for,
    status_resp,
};
use crate::sync::tests::sync_device_chain_tests::{
    DeviceChainFixture, build_device_chain_fixture, pin_fixture_root_identity,
};
use crate::sync::{SyncError, WriterKeyMap, hex_lower};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::create::{
    SeededDocCreateOutcome, SeededDocCreateTarget, create_seeded_document_with_recovery,
};
use super::{
    Seed409Class, classify_seed_create_409, fetch_container_projection_warming,
    fetch_document_projection_warming_into, normalize_policy_commit_error,
    warm_missing_update_device_signers,
};

pub(super) const NOW: &str = "2026-06-02T00:00:00.000Z";
const DEV_ID: &str = "22222222-2222-4222-8222-222222222222";

fn http_409(code: Option<&str>, body: Option<Value>) -> HttpStatusError {
    HttpStatusError {
        status: 409,
        code: code.map(str::to_owned),
        message: "conflict".to_owned(),
        retry_after_ms: None,
        body,
    }
}

pub(super) fn build_test_note(
    local_id: &str,
    key: &str,
    text: &str,
    actor: &UserActor,
) -> BuiltSeedDocument {
    let spec = SeedDocument {
        id: None,
        key: key.to_owned(),
        kind: "note".to_owned(),
        text: Some(text.to_owned()),
        fields: None,
        rows: None,
        row_ids: Vec::new(),
        attachments: Vec::new(),
        favorite: false,
        relative_dates: None,
    };
    build_seeded_loro_document(&SeedDocumentBuildInput {
        local_id,
        document: &spec,
        attachments: &[],
        seed_tag: Some("seed-test"),
        signing_private_key: &actor.author.signer_secret_key,
        writer_user_id: &actor.author.signer_user_id,
        timestamp_iso: NOW,
        runtime_peer_seed: None,
        strict_validation: false,
    })
    .unwrap()
}

/// Builds a `UserActor` signing as `device:{DEV_ID}:{fx.hash2}` using the
/// enrolled device ML-DSA-87 key from `DeviceChainFixture`.
pub(super) fn actor_for_enrolled_device(fx: &DeviceChainFixture, rng: &mut TestRng) -> UserActor {
    let dev_pk_b64 = fx.link1["addedDeviceKeys"][0]["signingPublicKey"]
        .as_str()
        .unwrap();
    let dev_pk = decode_canonical_base64(dev_pk_b64).unwrap();
    let mut kem_seed = [0_u8; 64];
    tearleads_client::ports::RngPort::fill_bytes(rng, &mut kem_seed).unwrap();
    let (encap_key, decap_key) = ml_kem1024_keygen(&kem_seed).unwrap();
    let fp = hex_lower(&sha256_bytes(&encap_key));
    UserActor {
        author: ContainerMutationAuthor {
            organization_id: "org-1".to_owned(),
            signer_user_id: fx.user_id.to_owned(),
            signer_device_id: format!("device:{DEV_ID}:{}", fx.hash2),
            signer_public_key: dev_pk,
            signer_secret_key: Zeroizing::new(fx.dev_sign_priv.clone()),
        },
        target: UserEncryptionTarget {
            user_id: fx.user_id.to_owned(),
            user_device_state_hash: fx.hash2.clone(),
            user_key_epoch: 1,
            public_key: encap_key,
            key_fingerprint: fp,
        },
        kem_sk: Zeroizing::new(decap_key),
    }
}

fn build_note_doc_and_proj(
    rng: &mut TestRng,
    actor: &UserActor,
    root_plan: &crate::sync::mutations::ContainerCreatePlan,
    doc_id: &str,
) -> (Value, Value) {
    let built = build_test_note("local-note-1", "note-1", "Initial body", actor);
    let plan = build_seeded_document_create_plan(
        &PureRustBulkCrypto,
        rng,
        &root_plan.writer_projection,
        doc_id,
        &built,
        &actor.author,
        NOW,
    )
    .unwrap();
    let (_, doc_proj) = build_meta_doc_projection(&plan.request, &root_plan.writer_projection);
    let dev_upd = build_forged_founding_update(
        rng,
        actor,
        &root_plan.container_key_epoch_id,
        &root_plan.container_kek,
        doc_id,
        &doc_proj,
        "Authored on Device 2",
    );
    (doc_proj, dev_upd)
}

#[test]
fn classify_seed_create_409_and_normalize_policy_commit_error_distinguish_all_409_classes() {
    assert_eq!(
        classify_seed_create_409(
            &http_409(Some("container_ancestor_rekeys_required"), None),
            false
        ),
        Seed409Class::StaleState {
            ancestor_rekeys_required: true
        }
    );
    assert_eq!(
        classify_seed_create_409(
            &http_409(Some("container_mutation_state_stale"), None),
            false
        ),
        Seed409Class::StaleState {
            ancestor_rekeys_required: false
        }
    );
    assert_eq!(
        classify_seed_create_409(&http_409(Some("document_sync_state_stale"), None), false),
        Seed409Class::StaleState {
            ancestor_rekeys_required: false
        }
    );
    for code in [
        "principal_policy_stale",
        "user_key_epoch_stale",
        "container_unavailable",
        "container_path_too_deep",
    ] {
        assert_eq!(
            classify_seed_create_409(&http_409(Some(code), None), true),
            Seed409Class::Propagate
        );
    }
    let slot_taken = http_409(
        None,
        Some(json!({
            "error": "Container system slot is already taken",
            "systemSlotTaken": true
        })),
    );
    assert_eq!(
        classify_seed_create_409(&slot_taken, true),
        Seed409Class::SystemSlotTaken
    );
    assert_eq!(
        classify_seed_create_409(&slot_taken, false),
        Seed409Class::AlreadyExists
    );
    for code in [
        None,
        Some("container_manifest_already_exists"),
        Some("document_manifest_already_exists"),
        Some("conflict"),
    ] {
        assert_eq!(
            classify_seed_create_409(&http_409(code, None), true),
            Seed409Class::AlreadyExists
        );
    }

    // Codeless 409 on policy commit becomes `principal_policy_stale`, preserving body.
    let codeless = SyncError::HttpStatus(Box::new(http_409(
        None,
        Some(json!({ "error": "Principal state version conflict" })),
    )));
    match normalize_policy_commit_error(codeless) {
        SeedError::Sync(SyncError::HttpStatus(h)) => {
            assert_eq!(h.status, 409);
            assert_eq!(h.code.as_deref(), Some("principal_policy_stale"));
            assert!(h.body.is_some());
        }
        other => panic!("expected normalized HttpStatus, got {other:?}"),
    }
    // Coded 409 and non-409 pass through unchanged.
    let coded = SyncError::HttpStatus(Box::new(http_409(Some("user_key_epoch_stale"), None)));
    match normalize_policy_commit_error(coded) {
        SeedError::Sync(SyncError::HttpStatus(h)) => {
            assert_eq!(h.code.as_deref(), Some("user_key_epoch_stale"));
        }
        other => panic!("unexpected {other:?}"),
    }
    let bad_req = SyncError::http_status(400, None, "bad".to_owned(), None, None);
    match normalize_policy_commit_error(bad_req) {
        SeedError::Sync(SyncError::HttpStatus(h)) => {
            assert_eq!(h.status, 400);
            assert_eq!(h.code, None);
        }
        other => panic!("unexpected {other:?}"),
    }
}

struct WarmingTestWorld {
    fx: DeviceChainFixture,
    dev_actor: UserActor,
    root_plan: crate::sync::mutations::ContainerCreatePlan,
    forged_root_proj: Value,
    doc_proj: Value,
    purge_proof: Value,
    sync_page_body: Value,
    chain_fetches: RefCell<usize>,
    serve_forged_chain: RefCell<bool>,
}

impl WarmingTestWorld {
    fn new(rng: &mut TestRng) -> Self {
        let fx = build_device_chain_fixture();
        let dev_actor = actor_for_enrolled_device(&fx, rng);
        let root_plan = make_root_plan(rng, "org-1", "ctr-root", &dev_actor);
        let (doc_proj, dev_update) =
            build_note_doc_and_proj(rng, &dev_actor, &root_plan, "doc-dev2");
        let purge_proof = build_valid_purge_proof(
            rng,
            &dev_actor,
            &root_plan.writer_projection,
            "doc-dev2",
            &doc_proj,
        );
        let mut forged_actor = actor_for_enrolled_device(&fx, rng);
        let (forged_verify_key, forged_signing_key) = ml_dsa87_keygen(&[0xEE; 32]).unwrap();
        forged_actor.author.signer_public_key = forged_verify_key;
        forged_actor.author.signer_secret_key = Zeroizing::new(forged_signing_key);
        let forged_root = make_root_plan(rng, "org-1", "ctr-forged", &forged_actor);
        let sync_page_body = json!({
            "documentId": "doc-dev2",
            "commitLsn": "0/16B3749",
            "commitLsnMode": "tracked",
            "acceptedOutgoingUpdateIds": [],
            "contentKeyBundles": [],
            "pullPage": {
                "hasMore": false, "nextCursor": Value::Null,
                "throughUpdateCount": 1, "throughUpdateId": dev_update["id"],
            },
            "updates": [dev_update],
        });
        Self {
            fx,
            dev_actor,
            root_plan,
            forged_root_proj: forged_root.writer_projection,
            doc_proj,
            purge_proof,
            sync_page_body,
            chain_fetches: RefCell::new(0),
            serve_forged_chain: RefCell::new(false),
        }
    }

    fn handle_http(&self, req: &HttpRequest) -> tearleads_client::ports::HttpResponse {
        let chain_path = format!("/auth/device-states/{}", self.fx.user_id);
        if req.url.ends_with(&chain_path) {
            *self.chain_fetches.borrow_mut() += 1;
            let links = if *self.serve_forged_chain.borrow() {
                json!([self.fx.link1, self.fx.forged_link2])
            } else {
                json!([self.fx.link1, self.fx.link2])
            };
            return status_resp(
                200,
                &json!({
                    "head": { "userId": self.fx.user_id, "version": 2, "stateHash": self.fx.hash2 },
                    "links": links,
                }),
            );
        }
        if req.url.ends_with("/containers/writer-projections/query") {
            let body: Value = serde_json::from_slice(&req.body).unwrap();
            let cid = body["containerIds"][0].as_str().unwrap();
            let proj = if cid == "ctr-forged" {
                &self.forged_root_proj
            } else {
                &self.root_plan.writer_projection
            };
            return encode_container_query_response(&[proj]);
        }
        if req.url.ends_with("/documents/writer-projections/query") {
            return encode_document_query_response(&self.doc_proj);
        }
        if req.url.ends_with("/documents/doc-dev2/sync") {
            return status_resp(200, &self.sync_page_body);
        }
        if req.url.ends_with("/documents/doc-dev2/purge") {
            return status_resp(200, &self.purge_proof);
        }
        panic!("unexpected url {}", req.url);
    }
}

fn assert_unpinned_warming_fails_closed(
    world: &WarmingTestWorld,
    ctx: &crate::sync::mutations::ContainerMutationContext<'_>,
    clock: &FixedClock,
) {
    let dir = TempTestDir::new("seed-resilience-unpinned");
    let mut db = open_chacha_db(&dir, "unpinned.db", 1);
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| world.handle_http(req));
    let mut client = authed_mock_client(&mut http, clock);
    let mut held = HeldProjectionCitations::default();
    let err = fetch_container_projection_warming(&mut db, &mut client, &mut held, "ctr-root", ctx)
        .unwrap_err();
    assert!(is_missing_projection_signer(&err), "got {err:?}");
    let doc_err = fetch_document_projection_warming_into(
        &mut db,
        &mut client,
        &mut held,
        "doc-dev2",
        ctx,
        &mut None,
    )
    .unwrap_err();
    assert!(is_missing_projection_signer(&doc_err), "got {doc_err:?}");
    let mut warmed_slot = None;
    let parsed_resp = parse_document_sync_response(&world.sync_page_body, "doc-dev2", 1).unwrap();
    let _ = warm_missing_update_device_signers(
        &mut db,
        &mut client,
        &parsed_resp.updates,
        &[],
        ctx,
        &mut warmed_slot,
    )
    .unwrap();
    assert!(warmed_slot.as_ref().is_none_or(WriterKeyMap::is_empty));
    assert_eq!(
        *world.chain_fetches.borrow(),
        0,
        "unpinned user must trigger 0 /auth/device-states fetches"
    );
}

pub(super) struct TestCtxParts {
    pub(super) keys: crate::sync::mutations::CallerUnwrapKeys,
    pub(super) users: StringMap<UserEncryptionTarget>,
    pub(super) groups: StringMap<crate::sync::mutations::GroupPrincipalPolicyRef>,
    pub(super) signers: WriterKeyMap,
}

impl TestCtxParts {
    pub(super) fn new(actor: &UserActor, signers: WriterKeyMap) -> Self {
        Self {
            keys: actor.caller_keys(),
            users: StringMap::new(),
            groups: StringMap::new(),
            signers,
        }
    }

    pub(super) fn ctx<'a>(
        &'a self,
        actor: &'a UserActor,
    ) -> crate::sync::mutations::ContainerMutationContext<'a> {
        let mut ctx = make_ctx(actor, &self.keys, &self.users, &self.groups, &self.signers);
        ctx.now_iso = NOW;
        ctx
    }
}

#[test]
fn warming_helpers_verify_enrolled_device_signers_and_reject_unpinned_or_forged_chains() {
    let mut rng = TestRng(41);
    let world = WarmingTestWorld::new(&mut rng);
    let parts = TestCtxParts::new(&world.dev_actor, WriterKeyMap::new());
    let ctx = parts.ctx(&world.dev_actor);
    let clock = FixedClock(100_000);

    // 1. Unpinned user makes 0 fetches and fails closed.
    assert_unpinned_warming_fails_closed(&world, &ctx, &clock);

    // 2. Pinned user with server-forged link2 fails closed.
    let dir_forged = TempTestDir::new("seed-resilience-forged-chain");
    let mut db_forged = open_chacha_db(&dir_forged, "forged.db", 2);
    pin_fixture_root_identity(&mut db_forged, &world.fx);
    *world.serve_forged_chain.borrow_mut() = true;
    let mut http_forged = DynamicMockHttp::new(|req: &HttpRequest| world.handle_http(req));
    let mut client_forged = authed_mock_client(&mut http_forged, &clock);
    let forged_err = fetch_container_projection_warming(
        &mut db_forged,
        &mut client_forged,
        &mut HeldProjectionCitations::default(),
        "ctr-root",
        &ctx,
    )
    .unwrap_err();
    assert!(
        matches!(forged_err, SyncError::Keying(_)),
        "expected keying refusal on forged link2, got {forged_err:?}"
    );
    *world.serve_forged_chain.borrow_mut() = false;

    // 3. Pinned user warms Device 2 for container, document, and pulled updates.
    let dir_ok = TempTestDir::new("seed-resilience-pinned-ok");
    let mut db_ok = open_chacha_db(&dir_ok, "ok.db", 3);
    pin_fixture_root_identity(&mut db_ok, &world.fx);
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| world.handle_http(req));
    let mut client = authed_mock_client(&mut http, &clock);
    let mut held = HeldProjectionCitations::default();
    let ctr =
        fetch_container_projection_warming(&mut db_ok, &mut client, &mut held, "ctr-root", &ctx)
            .unwrap();
    assert_eq!(ctr.as_value()["containerId"], "ctr-root");
    let verified_doc = fetch_document_projection_warming_into(
        &mut db_ok,
        &mut client,
        &mut held,
        "doc-dev2",
        &ctx,
        &mut None,
    )
    .unwrap();
    let mut known_keks = StringMap::from([(
        world.root_plan.container_key_epoch_id.clone(),
        world.root_plan.container_kek.clone(),
    )]);
    let pulled = pull_and_apply_verified_doc_pages(
        &mut db_ok,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &DocPullTarget {
            app_kind: "documents",
            local_id: "local-doc-dev2",
            document_id: "doc-dev2",
            extra_container_projection: Some(&world.root_plan.writer_projection),
            doc_projection: &verified_doc,
        },
        &ctx,
        &mut known_keks,
    )
    .unwrap();
    assert_eq!(pulled.accepted_update_count, 1);
    assert_eq!(
        pulled.first_accepted_writer_user_id.as_deref(),
        Some(world.fx.user_id)
    );

    // 4. Forged device keypair not enrolled in pinned chain fails closed.
    let atk_err =
        fetch_container_projection_warming(&mut db_ok, &mut client, &mut held, "ctr-forged", &ctx)
            .unwrap_err();
    assert!(is_missing_projection_signer(&atk_err), "got {atk_err:?}");
}

#[test]
fn create_seeded_document_retries_stale_409_and_propagates_outer_policy_409() {
    let dir = TempTestDir::new("seed-resilience-doc-409");
    let mut db = open_chacha_db(&dir, "doc409.db", 11);
    let mut rng = TestRng(51);
    let alice = UserActor::new(&mut rng, "org-1", "u-alice", "dev-1");
    let root_plan = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    seed_container(&mut db, "ctr-root", "org-1", None, true);
    let parts = TestCtxParts::new(&alice, signer_keys_for(&[&alice]));
    let ctx = parts.ctx(&alice);
    let built = build_test_note("local-stale", "note-stale", "Resilient body", &alice);

    let post_count = RefCell::new(0_usize);
    let proj_queries = RefCell::new(0_usize);
    let fail_code = RefCell::new(Some("document_sync_state_stale"));
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| {
        if req.url.ends_with("/containers/writer-projections/query") {
            *proj_queries.borrow_mut() += 1;
            return encode_container_query_response(&[&root_plan.writer_projection]);
        }
        if req.url.ends_with("/documents") {
            *post_count.borrow_mut() += 1;
            if let Some(code) = fail_code.borrow_mut().take() {
                return status_resp(409, &json!({ "code": code, "error": "stale" }));
            }
            let body: Value = serde_json::from_slice(&req.body).unwrap();
            return status_resp(201, &doc_create_ack(&body));
        }
        panic!("unexpected url {}", req.url);
    });
    let clock = FixedClock(100_000);
    let mut client = authed_mock_client(&mut http, &clock);
    let mut held = HeldProjectionCitations::default();
    let mut known_keks = StringMap::from([(
        root_plan.container_key_epoch_id.clone(),
        root_plan.container_kek.clone(),
    )]);
    let mut lane = SyncLanePorts::new(
        &mut db,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &mut held,
    );
    let target = SeededDocCreateTarget {
        local_id: "local-stale",
        document_id: "doc-stale-1",
        built: &built,
        timestamp_iso: NOW,
    };
    let outcome = create_seeded_document_with_recovery(
        &mut lane,
        "ctr-root",
        root_plan.writer_projection.clone(),
        &target,
        &ctx,
        &mut known_keks,
        &mut None,
    )
    .unwrap();
    assert!(matches!(outcome, SeededDocCreateOutcome::Created { .. }));
    assert_eq!(*post_count.borrow(), 2);
    assert_eq!(*proj_queries.borrow(), 1);

    // Outer policy staleness and permanent coded 409s propagate unchanged instead of
    // entering existing-document recovery.
    for code in ["principal_policy_stale", "container_unavailable"] {
        *fail_code.borrow_mut() = Some(code);
        let err = create_seeded_document_with_recovery(
            &mut lane,
            "ctr-root",
            root_plan.writer_projection.clone(),
            &target,
            &ctx,
            &mut known_keks,
            &mut None,
        )
        .err()
        .expect("coded 409 must propagate as error");
        assert!(matches!(
            err,
            SeedError::Sync(SyncError::HttpStatus(ref h))
                if h.status == 409 && h.code.as_deref() == Some(code)
        ));
    }
}

fn open_checkpointed_purge_db(
    world: &WarmingTestWorld,
    dev_ctx: &crate::sync::mutations::ContainerMutationContext<'_>,
    prefix: &str,
    seed: u8,
    pin: bool,
) -> (TempTestDir, tearleads_sqlite::NativeSqliteConnection) {
    let dir = TempTestDir::new(prefix);
    let mut db = open_chacha_db(&dir, "purge.db", seed);
    if pin {
        pin_fixture_root_identity(&mut db, &world.fx);
    }
    let _ = VerifiedWriterProjection::accept(
        &mut db,
        dev_ctx,
        world.root_plan.writer_projection.clone(),
    )
    .unwrap();
    (dir, db)
}

#[test]
fn purged_doc_warms_enrolled_device_and_fails_closed_when_unpinned() {
    let mut rng = TestRng(47);
    let world = WarmingTestWorld::new(&mut rng);
    let parts = TestCtxParts::new(&world.dev_actor, WriterKeyMap::new());
    let ctx = parts.ctx(&world.dev_actor);
    let dev_parts = TestCtxParts::new(&world.dev_actor, signer_keys_for(&[&world.dev_actor]));
    let dev_ctx = dev_parts.ctx(&world.dev_actor);
    let clock = FixedClock(100_000);
    let purge_target = PurgedSeedDocTarget {
        document_id: "doc-dev2",
        organization_id: "org-1",
        folder: &world.root_plan.writer_projection,
        now_iso: NOW,
    };
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| world.handle_http(req));
    let mut client = authed_mock_client(&mut http, &clock);

    // 1. Security negative control: unpinned root identity fails closed on Device-2 purge.
    let (_dir_u, mut db_u) = open_checkpointed_purge_db(
        &world,
        &dev_ctx,
        "seed-resilience-purge-unpinned",
        21,
        false,
    );
    let err = verify_and_pin_purged_online_document(
        &mut db_u,
        &mut client,
        &purge_target,
        &ctx,
        &mut None,
    )
    .unwrap_err();
    assert!(
        matches!(err, SeedError::Sync(SyncError::MissingPurgeProof)),
        "got {err:?}"
    );
    assert!(
        get_document_purge_checkpoint(&mut db_u, "doc-dev2")
            .unwrap()
            .is_none()
    );
    assert_eq!(*world.chain_fetches.borrow(), 0);

    // 2. Security negative control: pinned root identity with forged device chain fails closed.
    let (_dir_f, mut db_f) =
        open_checkpointed_purge_db(&world, &dev_ctx, "seed-resilience-purge-forged", 22, true);
    *world.serve_forged_chain.borrow_mut() = true;
    let forged_err = verify_and_pin_purged_online_document(
        &mut db_f,
        &mut client,
        &purge_target,
        &ctx,
        &mut None,
    )
    .unwrap_err();
    assert!(
        matches!(forged_err, SeedError::Sync(SyncError::Keying(_))),
        "got {forged_err:?}"
    );
    assert!(
        get_document_purge_checkpoint(&mut db_f, "doc-dev2")
            .unwrap()
            .is_none()
    );
    *world.serve_forged_chain.borrow_mut() = false;

    // 3. Pinned root identity warms Device 2 directly inside purge verification.
    let (_dir_c, mut db_c) =
        open_checkpointed_purge_db(&world, &dev_ctx, "seed-resilience-purge-cold", 23, true);
    verify_and_pin_purged_online_document(&mut db_c, &mut client, &purge_target, &ctx, &mut None)
        .unwrap();
    assert!(
        get_document_purge_checkpoint(&mut db_c, "doc-dev2")
            .unwrap()
            .is_some()
    );
    assert_eq!(*world.chain_fetches.borrow(), 2);
}

#[test]
fn held_container_and_purge_reuse_cached_warmed_device_chain() {
    let mut rng = TestRng(48);
    let world = WarmingTestWorld::new(&mut rng);
    let parts = TestCtxParts::new(&world.dev_actor, WriterKeyMap::new());
    let ctx = parts.ctx(&world.dev_actor);
    let clock = FixedClock(100_000);
    let dir_ok = TempTestDir::new("seed-resilience-purge-cache");
    let mut db_ok = open_chacha_db(&dir_ok, "ok.db", 22);
    pin_fixture_root_identity(&mut db_ok, &world.fx);
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| world.handle_http(req));
    let mut client = authed_mock_client(&mut http, &clock);
    let mut held = HeldProjectionCitations::default();
    let mut warmed = None;
    let mut held_map = BTreeMap::from([(
        "ctr-root".to_owned(),
        world.root_plan.writer_projection.clone(),
    )]);

    // Repeated held-folder document reads and a Device-2 purge share ONE chain fetch.
    for _ in 0..4 {
        let _ = current_container_projection(
            &mut db_ok,
            &mut client,
            &mut held,
            &mut held_map,
            "ctr-root",
            &ctx,
            &mut warmed,
        )
        .unwrap();
    }
    verify_and_pin_purged_online_document(
        &mut db_ok,
        &mut client,
        &PurgedSeedDocTarget {
            document_id: "doc-dev2",
            organization_id: "org-1",
            folder: &world.root_plan.writer_projection,
            now_iso: NOW,
        },
        &ctx,
        &mut warmed,
    )
    .unwrap();
    assert!(
        get_document_purge_checkpoint(&mut db_ok, "doc-dev2")
            .unwrap()
            .is_some()
    );
    assert_eq!(*world.chain_fetches.borrow(), 1);
}
