//! Unit tests for `runtime_peer_seed` peer-ID parity, on-demand peer user
//! identity-pin + device-chain warming (`PeerChainWarmupStep`), and resumable
//! step-machine pause/resume invariants without savepoint or RNG replay.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::similar_names,
    clippy::too_many_lines
)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpHeader, HttpMethod, HttpResponse};
use tearleads_client::repos::documents::{DocumentRecord, DocumentSyncFailure, upsert_document};
use tearleads_client::repos::identity_pins::{
    get_trusted_user_identity_pin, get_user_device_chain_checkpoint,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringSet;
use tearleads_core::canonical::{StringMap, device_signer_name};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::{ml_dsa87_keygen, ml_kem1024_keygen};
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::auth::device_keys::{
    AuthorDeviceStateInput, AuthoredDeviceSpec, DeviceStateSigner, author_user_device_state,
};
use crate::blobs::PureRustBulkCrypto;
use crate::test_support::TestRng;

use crate::sync::documents::document_sync_types::WriterKeyIdentity;
use crate::sync::hex_lower;
use crate::sync::mutations::author::ContainerMutationAuthor;
use crate::sync::mutations::wraps::CallerUnwrapKeys;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_doc_pull::{
    derive_record_peer_id, resolve_document_peer_id, resolve_document_peer_id_with_seed,
};
use crate::sync::runner::executor_peer_warmup::PeerChainWarmupStep;
use crate::sync::steps::step_http::{
    ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps, SyncStepProgress,
};

fn make_author(seed: u8) -> ContainerMutationAuthor {
    let (pk, sk) = ml_dsa87_keygen(&[seed; 32]).unwrap();
    ContainerMutationAuthor {
        organization_id: "org-1".to_owned(),
        signer_user_id: "user-self".to_owned(),
        signer_device_id: "dev-self".to_owned(),
        signer_public_key: pk,
        signer_secret_key: Zeroizing::new(sk),
    }
}

fn json_ok(body: &Value) -> HttpResponse {
    HttpResponse {
        status: 200,
        headers: vec![HttpHeader {
            name: "content-type".to_owned(),
            value: "application/json".to_owned(),
        }],
        body: serde_json::to_vec(body).unwrap(),
    }
}

struct PeerFixture {
    user_id: String,
    device_id: String,
    root_sign_pk: Vec<u8>,
    root_kem_pk: Vec<u8>,
    dev_sign_pk: Vec<u8>,
    dev_sign_fp: String,
    genesis_state_hash: String,
    identity_response: Value,
    device_states_response: Value,
}

fn build_signed_peer_fixture(seed: u8, user_id: &str, device_id: &str) -> PeerFixture {
    let (root_sign_pk, root_sign_sk) = ml_dsa87_keygen(&[seed; 32]).unwrap();
    let (root_kem_pk, _) = ml_kem1024_keygen(&[seed.wrapping_add(1); 64]).unwrap();
    let (dev_sign_pk, _) = ml_dsa87_keygen(&[seed.wrapping_add(2); 32]).unwrap();
    let (dev_kem_pk, _) = ml_kem1024_keygen(&[seed.wrapping_add(3); 64]).unwrap();
    let mut rng = TestRng(seed.wrapping_add(100));
    let epoch_secret = [seed.wrapping_add(4); 32];
    let authored = author_user_device_state(
        &PureRustBulkCrypto,
        &mut rng,
        &AuthorDeviceStateInput {
            user_id,
            root_signing_public_key: &root_sign_pk,
            root_recovery_public_key: &root_kem_pk,
            previous: None,
            add_devices: &[AuthoredDeviceSpec {
                device_id,
                signing_public_key: &dev_sign_pk,
                encapsulation_public_key: &dev_kem_pk,
                label: Some("Peer Laptop"),
                descriptor: None,
            }],
            remove_device_ids: &[],
            update_device_labels: &StringMap::new(),
            update_device_descriptors: &StringMap::new(),
            key_epoch_secrets: &[epoch_secret],
            signer: DeviceStateSigner::Root {
                signing_secret_key: &root_sign_sk,
            },
            signed_at: "2026-04-07T00:00:00.000Z",
        },
    )
    .unwrap();
    let pop = crate::test_support::test_signed_root_identity_pop(
        "https://api.example",
        user_id,
        &root_sign_pk,
        &root_sign_sk,
        &root_kem_pk,
    );
    let identity_response = json!({
        "userId": user_id,
        "signingPublicKey": encode_canonical_base64(&root_sign_pk),
        "signingKeyFingerprint": hex_lower(&sha256_bytes(&root_sign_pk)),
        "encapsulationPublicKey": encode_canonical_base64(&root_kem_pk),
        "encapsulationKeyFingerprint": hex_lower(&sha256_bytes(&root_kem_pk)),
        "rootIdentityPop": pop,
    });
    let device_states_response = json!({
        "userId": user_id,
        "headVersion": authored.version,
        "headStateHash": authored.state_hash,
        "hasMore": false,
        "links": [authored.bundle_json["link"].clone()],
    });
    PeerFixture {
        user_id: user_id.to_owned(),
        device_id: device_id.to_owned(),
        root_sign_pk,
        root_kem_pk,
        dev_sign_fp: hex_lower(&sha256_bytes(&dev_sign_pk)),
        dev_sign_pk,
        genesis_state_hash: authored.state_hash,
        identity_response,
        device_states_response,
    }
}

#[test]
fn runtime_peer_seed_matches_record_peer_derivation_before_and_after_peer_salt() {
    let mut storage = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut storage, 1_775_044_800_000).unwrap();

    let mut rec = DocumentRecord {
        app_kind: "documents".to_owned(),
        local_id: "doc-local-1".to_owned(),
        document_id: Some("doc-srv-1".to_owned()),
        access_epoch: 1,
        access_state_hash: Some("a".repeat(64)),
        effective_access_level: "write".to_owned(),
        last_commit_lsn: None,
        pending_base_version: None,
        pull_continuation: None,
        peer_salt: None,
        committed_version: None,
        recovery_generation: 0,
        recovery_document_id: None,
        snapshot_end_version: String::new(),
        restored_from_backup: false,
        sync_failure: DocumentSyncFailure::None,
        updated_at: "2026-04-07T00:00:00.000Z".to_owned(),
    };
    upsert_document(&mut storage, &rec).unwrap();

    let seed = "runtime-seed-parity-check-v1";
    let exec =
        DefaultSyncLaneExecutor::new(make_author(1), CallerUnwrapKeys::default(), "documents", 99)
            .with_runtime_peer_seed(seed);

    // Without peer_salt: must match derive_record_peer_id(seed, Some(user_id), local_id, None)
    let expected_unsalted =
        derive_record_peer_id(seed, Some("user-self"), "doc-local-1", None).unwrap();
    let actual_unsalted = exec
        .peer_id_for_document(&mut storage, "documents", "doc-local-1")
        .unwrap();
    assert_eq!(actual_unsalted, expected_unsalted);
    assert_ne!(
        actual_unsalted, 99,
        "runtime_peer_seed must not collapse to raw base_peer_id"
    );

    // After rebase writes peer_salt: non-canonical device id uses seed, canonical enrolled uses HKDF.
    rec.peer_salt = Some("salt-rebase-409".to_owned());
    upsert_document(&mut storage, &rec).unwrap();
    let expected_seed_salted = derive_record_peer_id(
        seed,
        Some("user-self"),
        "doc-local-1",
        Some("salt-rebase-409"),
    )
    .unwrap();
    let actual_salted = exec
        .peer_id_for_document(&mut storage, "documents", "doc-local-1")
        .unwrap();
    assert_eq!(actual_salted, expected_seed_salted);
    assert_ne!(actual_salted, expected_unsalted);

    let mut enrolled = make_author(1);
    enrolled.signer_device_id = format!(
        "device:11111111-1111-4111-8111-111111111111:{}",
        "a".repeat(64)
    );
    let hkdf_exec =
        DefaultSyncLaneExecutor::new(enrolled, CallerUnwrapKeys::default(), "documents", 99)
            .with_runtime_peer_seed(seed);
    let expected_hkdf = crate::sync::peer_claim::derive_signed_record_peer_id(
        &hkdf_exec.author().signer_public_key,
        "doc-srv-1",
        "salt-rebase-409",
    )
    .unwrap();
    assert_eq!(
        hkdf_exec
            .peer_id_for_document(&mut storage, "documents", "doc-local-1")
            .unwrap(),
        expected_hkdf
    );

    // Legacy executor without runtime_peer_seed still honors resolve_document_peer_id fallback
    let legacy =
        resolve_document_peer_id(&mut storage, "documents", "doc-local-1", 99, "user-self")
            .unwrap();
    let legacy_via_seed = resolve_document_peer_id_with_seed(
        &mut storage,
        "documents",
        "doc-local-1",
        None,
        99,
        "user-self",
        None,
    )
    .unwrap();
    assert_eq!(legacy, legacy_via_seed);
}

#[test]
fn peer_chain_warmup_pins_identity_registers_signers_and_refuses_equivocation() {
    let mut storage = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut storage, 1_775_044_800_000).unwrap();
    let mut exec = DefaultSyncLaneExecutor::new(
        make_author(10),
        CallerUnwrapKeys::default(),
        "documents",
        11,
    );
    let peer = build_signed_peer_fixture(
        20,
        "22222222-3333-4444-8555-666666666666",
        "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    );
    let mut rng = TestRng(7);
    let mut held = HeldProjectionCitations::default();
    let mut attempted = StringSet::new();

    let mut step = PeerChainWarmupStep::new_in(None, vec![peer.user_id.clone()], &attempted);
    let env = StepHttpEnv {
        api_origin: "https://api.example",
        bearer_token: Some("tok-1"),
        now_ms: 1_775_044_800_000,
        now_iso: "2026-04-07T00:00:00.000Z",
    };

    // Step 1: emits GET /auth/user-identity/{userId}
    let req1 = {
        let mut deps = StepRuntimeDeps::<
            ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, TestRng>,
        > {
            exec: &mut exec,
            storage: &mut storage,
            blob_store: None,
            crypto: &PureRustBulkCrypto,
            rng: &mut rng,
            held_citations: &mut held,
            editing_sessions: None,
            env,
        };
        match step.step(&mut deps, None, &mut attempted).unwrap() {
            SyncStepProgress::NeedHttp(req) => req,
            SyncStepProgress::Done(()) => panic!("expected user-identity HTTP request"),
        }
    };
    assert_eq!(req1.method, HttpMethod::Get);
    assert!(
        req1.url
            .ends_with(&format!("/auth/user-identity/{}", peer.user_id))
    );

    // Step 2: deliver identity -> pins identity and emits GET /auth/device-states/{userId}
    let req2 = {
        let mut deps = StepRuntimeDeps::<
            ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, TestRng>,
        > {
            exec: &mut exec,
            storage: &mut storage,
            blob_store: None,
            crypto: &PureRustBulkCrypto,
            rng: &mut rng,
            held_citations: &mut held,
            editing_sessions: None,
            env,
        };
        match step
            .step(
                &mut deps,
                Some(Ok(json_ok(&peer.identity_response))),
                &mut attempted,
            )
            .unwrap()
        {
            SyncStepProgress::NeedHttp(req) => req,
            SyncStepProgress::Done(()) => panic!("expected device-states HTTP request"),
        }
    };
    assert!(
        req2.url
            .contains(&format!("/auth/device-states/{}", peer.user_id))
    );

    // Step 3: deliver device-states -> verifies chain, persists checkpoint, registers signers
    {
        let mut deps = StepRuntimeDeps::<
            ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, TestRng>,
        > {
            exec: &mut exec,
            storage: &mut storage,
            blob_store: None,
            crypto: &PureRustBulkCrypto,
            rng: &mut rng,
            held_citations: &mut held,
            editing_sessions: None,
            env,
        };
        let done = step
            .step(
                &mut deps,
                Some(Ok(json_ok(&peer.device_states_response))),
                &mut attempted,
            )
            .unwrap();
        assert!(matches!(done, SyncStepProgress::Done(())));
    }

    // Verify SQLite pin, checkpoint, and registered executor signers
    let pin = get_trusted_user_identity_pin(&mut storage, "https://api.example", &peer.user_id)
        .unwrap()
        .expect("identity pin persisted");
    assert_eq!(
        pin.signing_key_fingerprint,
        hex_lower(&sha256_bytes(&peer.root_sign_pk))
    );
    assert_eq!(
        pin.encapsulation_key_fingerprint,
        hex_lower(&sha256_bytes(&peer.root_kem_pk))
    );
    let ckpt = get_user_device_chain_checkpoint(
        &mut storage,
        "https://api.example",
        &peer.user_id,
        &pin.signing_key_fingerprint,
        &pin.encapsulation_key_fingerprint,
    )
    .unwrap()
    .expect("device chain checkpoint persisted");
    assert_eq!(ckpt.version, 1);
    assert_eq!(ckpt.state_hash, peer.genesis_state_hash);

    let canonical_dev = device_signer_name(&peer.device_id, &peer.genesis_state_hash).unwrap();
    assert_eq!(
        exec.signer_public_keys()
            .get(&WriterKeyIdentity::new(
                &peer.user_id,
                &canonical_dev,
                &peer.dev_sign_fp
            ))
            .map(Vec::as_slice),
        Some(peer.dev_sign_pk.as_slice())
    );
    assert!(exec.trusted_user_chain(&peer.user_id).is_some());

    // Second warmup for the same user skips GET /auth/user-identity because the pin exists!
    let mut attempted2 = StringSet::new();
    let mut step2 = PeerChainWarmupStep::new_in(None, vec![peer.user_id.clone()], &attempted2);
    let next_req = {
        let mut deps = StepRuntimeDeps::<
            ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, TestRng>,
        > {
            exec: &mut exec,
            storage: &mut storage,
            blob_store: None,
            crypto: &PureRustBulkCrypto,
            rng: &mut rng,
            held_citations: &mut held,
            editing_sessions: None,
            env,
        };
        match step2.step(&mut deps, None, &mut attempted2).unwrap() {
            SyncStepProgress::NeedHttp(req) => req,
            SyncStepProgress::Done(()) => panic!("expected incremental device-states request"),
        }
    };
    assert!(
        next_req.url.contains("/auth/device-states/"),
        "pinned collaborator should skip /auth/user-identity and check device-states directly"
    );

    // 404 on unknown user skips without pinning or registering any signer key
    let missing_uid = "99999999-8888-4777-8666-555555555555";
    let mut attempted3 = StringSet::new();
    let mut step3 = PeerChainWarmupStep::new_in(None, vec![missing_uid.to_owned()], &attempted3);
    let mut deps =
        StepRuntimeDeps::<ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, TestRng>> {
            exec: &mut exec,
            storage: &mut storage,
            blob_store: None,
            crypto: &PureRustBulkCrypto,
            rng: &mut rng,
            held_citations: &mut held,
            editing_sessions: None,
            env,
        };
    let req_missing = step3.step(&mut deps, None, &mut attempted3).unwrap();
    assert!(matches!(req_missing, SyncStepProgress::NeedHttp(_)));
    let not_found = HttpResponse {
        status: 404,
        headers: Vec::new(),
        body: br#"{"error":"not_found"}"#.to_vec(),
    };
    let skipped = step3
        .step(&mut deps, Some(Ok(not_found)), &mut attempted3)
        .unwrap();
    assert!(matches!(skipped, SyncStepProgress::Done(())));
    assert!(
        get_trusted_user_identity_pin(deps.storage, "https://api.example", missing_uid)
            .unwrap()
            .is_none()
    );
    assert!(deps.exec.trusted_user_chain(missing_uid).is_none());

    // Tampered signingKeyFingerprint on /auth/user-identity/{uid} must fail closed
    let bad_uid = "88888888-7777-4666-8555-444444444444";
    let mut bad_identity = peer.identity_response.clone();
    bad_identity["userId"] = json!(bad_uid);
    bad_identity["signingKeyFingerprint"] = json!("0".repeat(64));
    let mut attempted4 = StringSet::new();
    let mut step4 = PeerChainWarmupStep::new_in(None, vec![bad_uid.to_owned()], &attempted4);
    assert!(matches!(
        step4.step(&mut deps, None, &mut attempted4).unwrap(),
        SyncStepProgress::NeedHttp(_)
    ));
    let err = step4.step(&mut deps, Some(Ok(json_ok(&bad_identity))), &mut attempted4);
    assert!(
        err.is_err(),
        "mismatched signingKeyFingerprint must fail closed"
    );
    assert!(
        get_trusted_user_identity_pin(deps.storage, "https://api.example", bad_uid)
            .unwrap()
            .is_none()
    );

    // Equivocation: serving a forked/different device chain for an already-pinned user
    // (same userId, different root key signing the chain) must fail closed!
    let forked =
        build_signed_peer_fixture(99, &peer.user_id, "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff");
    let mut attempted5 = StringSet::new();
    let mut step5 = PeerChainWarmupStep::new_in(None, vec![peer.user_id.clone()], &attempted5);
    assert!(matches!(
        step5.step(&mut deps, None, &mut attempted5).unwrap(),
        SyncStepProgress::NeedHttp(_)
    ));
    let equiv_err = step5
        .step(
            &mut deps,
            Some(Ok(json_ok(&forked.device_states_response))),
            &mut attempted5,
        )
        .unwrap_err();
    assert_ne!(equiv_err.to_string(), "");
    // Checkpoint must remain at the original verified genesis state hash.
    let ckpt_after = get_user_device_chain_checkpoint(
        deps.storage,
        "https://api.example",
        &peer.user_id,
        &pin.signing_key_fingerprint,
        &pin.encapsulation_key_fingerprint,
    )
    .unwrap()
    .expect("original checkpoint preserved");
    assert_eq!(ckpt_after.state_hash, peer.genesis_state_hash);
}
