#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Regression tests for online seed verified purge-proof pinning
//! (`seedPurgedDocument`) and 409 founding-update author/content guards
//! (`seedFoundingUpdate`).

use std::cell::RefCell;
use std::collections::BTreeMap;

use serde_json::json;
use tearleads_client::ports::HttpRequest;
use tearleads_client::repos::checkpoints::get_document_purge_checkpoint;
use tearleads_client::repos::documents::get_document;
use tearleads_core::canonical::StringMap;

use crate::blobs::{MemoryBlobStore, PureRustBulkCrypto};
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::tests::sync_container_query_helpers::share_container_with_writer;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, authed_mock_client, make_ctx, make_root_plan,
    signer_keys_for,
};
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db, seed_container};

use super::SeedError;
use super::deterministic::{derive_stable_document_id, seed_local_id};
use super::runner::{SeedContinuityOnlineInput, seed_continuity_online};
use super::spec::load_continuity_assets;
use super::tests_doc_recovery::run_recovery_online;
use super::tests_metadata_guards::NoRoster;
use super::tests_online_race_harness::{
    RaceMockServer, build_forged_founding_update, build_valid_purge_proof, handle_race_mock_http,
};
use super::tests_online_resume::build_mini_online_source;

struct OnlineTestEnv<'a> {
    dir: &'a TempTestDir,
    clock: &'a FixedClock,
    alice: &'a UserActor,
    root_proj: &'a serde_json::Value,
    signing_key: &'a [u8; 32],
}

impl OnlineTestEnv<'_> {
    fn run_fresh<H: tearleads_client::ports::HttpPort>(
        &self,
        db_name: &str,
        db_seed: u8,
        client: &mut crate::sync::http::SyncHttpClient<'_, H, FixedClock>,
        rng: &mut TestRng,
        source: &mut super::spec::MemoryAssetSource,
        held: &mut HeldProjectionCitations,
    ) -> (
        tearleads_sqlite::NativeSqliteConnection,
        MemoryBlobStore,
        Result<super::runner::SeedContinuityOnlineReport, SeedError>,
    ) {
        let mut db = open_chacha_db(self.dir, db_name, db_seed);
        let mut blobs = MemoryBlobStore::new();
        seed_container(&mut db, "ctr-root", "org-1", None, true);
        let res = run_recovery_online(
            &mut db,
            &mut blobs,
            client,
            rng,
            self.clock,
            source,
            held,
            self.alice,
            self.root_proj,
            self.signing_key,
        );
        (db, blobs, res)
    }
}

#[test]
fn verified_purge_proof_pins_and_skips_while_missing_or_forged_proof_fails_closed() {
    let dir = TempTestDir::new("seed-purged-doc");
    let mut rng = TestRng(241);
    let clock = FixedClock(1_775_001_600_000);
    let alice = UserActor::new(&mut rng, "org-1", "user-alice", "dev-alice");
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    let signing_key = [81_u8; 32];
    let mut source = build_mini_online_source();
    let assets = load_continuity_assets(&mut source).unwrap();
    let note_local =
        seed_local_id(&signing_key, "ctr-root", &assets.dataset_sha256, "note/0").unwrap();
    let note_doc_id = derive_stable_document_id(&note_local);
    let env = OnlineTestEnv {
        dir: &dir,
        clock: &clock,
        alice: &alice,
        root_proj: &root.writer_projection,
        signing_key: &signing_key,
    };

    let srv = RefCell::new(RaceMockServer::new(root.writer_projection.clone()));
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| handle_race_mock_http(req, &srv));
    let mut client = authed_mock_client(&mut http, &clock);
    let mut held = HeldProjectionCitations::default();
    let _ = env
        .run_fresh("d1.db", 242, &mut client, &mut rng, &mut source, &mut held)
        .2
        .unwrap();

    let note_proj = srv
        .borrow_mut()
        .doc_projections
        .remove(&note_doc_id)
        .unwrap();
    let valid_proof = build_valid_purge_proof(
        &mut rng,
        &alice,
        &root.writer_projection,
        &note_doc_id,
        &note_proj,
    );

    // 1. Unverified HTTP 410 (forged signature) MUST fail closed without pinning.
    let mut forged = valid_proof.clone();
    forged["purgeEvent"]["event"]["signature"] = json!("AAAA");
    {
        let mut st = srv.borrow_mut();
        st.force_409_existing = true;
        st.purged_doc_status.insert(note_doc_id.clone(), 410);
        st.purge_proofs.insert(note_doc_id.clone(), forged);
    }
    let (mut db_bad, _, bad_res) =
        env.run_fresh("bad.db", 243, &mut client, &mut rng, &mut source, &mut held);
    assert!(bad_res.is_err());
    assert!(
        get_document_purge_checkpoint(&mut db_bad, &note_doc_id)
            .unwrap()
            .is_none()
    );

    // 2. HTTP 409 + 404 doc projection + valid signed purge proof pins and skips.
    {
        let mut st = srv.borrow_mut();
        st.purged_doc_status.insert(note_doc_id.clone(), 409);
        st.purge_proofs.insert(note_doc_id.clone(), valid_proof);
    }
    let (mut db2, mut blobs2, r2) =
        env.run_fresh("d2.db", 244, &mut client, &mut rng, &mut source, &mut held);
    assert_eq!(r2.unwrap().documents_skipped_purged, 1);
    assert!(
        get_document_purge_checkpoint(&mut db2, &note_doc_id)
            .unwrap()
            .is_some()
    );

    // 3. Rerun honors local purge pin with zero POST /documents for note_doc_id.
    srv.borrow_mut().doc_post_ids.clear();
    let r3 = run_recovery_online(
        &mut db2,
        &mut blobs2,
        &mut client,
        &mut rng,
        &clock,
        &mut source,
        &mut held,
        &alice,
        &root.writer_projection,
        &signing_key,
    )
    .unwrap();
    assert_eq!(r3.documents_skipped_purged, 1);
    assert!(!srv.borrow().doc_post_ids.contains(&note_doc_id));
}

#[test]
fn founding_update_wrong_author_or_tampered_content_refuses_409_recovery() {
    for case in ["wrong_author", "tampered_content"] {
        run_founding_refusal_case(case);
    }
}

fn run_founding_refusal_case(case: &str) {
    let dir = TempTestDir::new(&format!("seed-founding-{case}"));
    let mut rng = TestRng(251);
    let clock = FixedClock(1_775_001_600_000);
    let (alice, bob) = (
        UserActor::new(&mut rng, "org-1", "user-alice", "dev-alice"),
        UserActor::new(&mut rng, "org-1", "user-bob", "dev-bob"),
    );
    let root = make_root_plan(&mut rng, "org-1", "ctr-root", &alice);
    let (shared_root_proj, _) = share_container_with_writer(
        &mut SplitMixRng(900),
        &root.writer_projection,
        &alice,
        &bob,
        "2026-04-01T00:00:01.000Z",
    );
    let signing_key = [82_u8; 32];
    let mut source = build_mini_online_source();
    let assets = load_continuity_assets(&mut source).unwrap();
    let note_local =
        seed_local_id(&signing_key, "ctr-root", &assets.dataset_sha256, "note/0").unwrap();
    let note_doc_id = derive_stable_document_id(&note_local);
    let env = OnlineTestEnv {
        dir: &dir,
        clock: &clock,
        alice: &alice,
        root_proj: &shared_root_proj,
        signing_key: &signing_key,
    };

    let srv = RefCell::new(RaceMockServer::new(shared_root_proj.clone()));
    let mut http = DynamicMockHttp::new(|req: &HttpRequest| handle_race_mock_http(req, &srv));
    let mut client = authed_mock_client(&mut http, &clock);
    let mut held = HeldProjectionCitations::default();
    let _ = env
        .run_fresh("d1.db", 252, &mut client, &mut rng, &mut source, &mut held)
        .2
        .unwrap();

    let bad_update = {
        let st = srv.borrow();
        let signer = if case == "wrong_author" { &bob } else { &alice };
        let text = if case == "wrong_author" {
            "Welcome Note"
        } else {
            "Tampered Founding Content"
        };
        build_forged_founding_update(
            &mut rng,
            signer,
            &root.container_key_epoch_id,
            &root.container_kek,
            &note_doc_id,
            &st.doc_projections[&note_doc_id],
            text,
        )
    };
    {
        let mut st = srv.borrow_mut();
        st.force_409_existing = true;
        st.stored_updates.insert(note_doc_id, vec![bad_update]);
    }

    let (mut db2, mut blobs2) = (open_chacha_db(&dir, "d2.db", 253), MemoryBlobStore::new());
    seed_container(&mut db2, "ctr-root", "org-1", None, true);
    let (caller_keys, empty_groups) = (alice.caller_keys(), StringMap::new());
    let user_targets = StringMap::from([("user-alice".to_owned(), alice.target.clone())]);
    let signers = signer_keys_for(&[&alice, &bob]);
    let err = seed_continuity_online(
        &mut db2,
        &mut blobs2,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &clock,
        &mut source,
        &mut held,
        SeedContinuityOnlineInput {
            organization_id: "org-1",
            root_id: "ctr-root",
            root_projection: shared_root_proj,
            signing_private_key: &signing_key,
            epoch1_user_encryption_secret_key: &alice.kem_sk,
            reference_date: Some("2026-04-01"),
            mutation_ctx: make_ctx(&alice, &caller_keys, &user_targets, &empty_groups, &signers),
            container_projections: BTreeMap::new(),
            known_keks: StringMap::new(),
            existing_grants: Vec::new(),
            owner_self_contact_local_id: None,
            owner_encapsulation_public_key_b64: None,
        },
        NoRoster::None,
    )
    .unwrap_err();
    assert!(
        matches!(err, SeedError::VerificationFailed(_)),
        "case={case} err={err:?}"
    );
    assert!(
        get_document(&mut db2, "documents", &note_local)
            .unwrap()
            .is_none()
    );
}
