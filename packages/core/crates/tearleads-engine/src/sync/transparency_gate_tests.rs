//! Online Gate 3 transparency enforcement & threat tests for
//! `GET /auth/user-identity/:userId` across `fetch_and_pin_user_identity`,
//! `fetch_and_pin_user_identity_for_org`, and `UserIdentityReadStep` (`#3771`).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, StoragePort};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, get_trusted_user_identity_pin,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::transparency_pins::get_transparency_log_pin;
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use tearleads_core::transparency::{
    LogProofBundle, TransparencyLeaf, TransparencyTrustManifest, TransparencyVerificationPolicy,
    parse_known_checkpoints_json, verify_root_identity_pop,
};
use tearleads_sqlite::NativeSqliteConnection;

use crate::auth::device_enrollment::RootKeyMaterial;
use crate::auth_device_enrollment_tests::gen_root_keys;
use crate::sync::auth::{
    ExpectedUserIdentityFingerprints, fetch_and_pin_user_identity,
    fetch_and_pin_user_identity_for_org,
};
use crate::sync::error::find_header;
use crate::sync::http::SyncHttpClient;
use crate::sync::transparency_gate::{
    KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER, parse_now_unix_seconds,
};
use crate::sync::user_identity_step::UserIdentityReadStep;
use crate::sync::verified_read::{VerifiedReadProgress, VerifiedReadStep};
use crate::sync::{SyncError, artifact_from_json};
use crate::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::test_support::{FixedClock, TestRng, test_signed_root_identity_json};
use crate::transparency::{TransparencyLogScope, capture_expected_transparency_pins};
use crate::transparency_enforce_tests::{
    EngineLogFixture, GLOBAL_LOG, enforce_single, make_manifest, open_db,
};

pub(super) const ORIGIN: &str = "https://api.tearleads.test";
pub(super) const NOW_ISO: &str = "2026-12-29T12:00:00.000Z";
const LATER_EXPIRED_ISO: &str = "2026-12-30T13:00:00.000Z";

pub(super) fn now_unix() -> u64 {
    parse_now_unix_seconds(NOW_ISO).unwrap()
}

pub(super) fn setup_log(
    seed: u8,
) -> (
    NativeSqliteConnection,
    EngineLogFixture,
    TransparencyTrustManifest,
    FixedClock,
) {
    let db = open_db();
    let fx = EngineLogFixture::new(GLOBAL_LOG, [seed; 32], "witness.alpha", [seed + 0x10; 32]);
    let manifest = make_manifest(&fx, None);
    let clock = FixedClock(now_unix() * 1_000);
    (db, fx, manifest, clock)
}

pub(super) fn encode_proof_envelope(bundles: &[LogProofBundle]) -> Value {
    let logs: Vec<Value> = bundles
        .iter()
        .map(|b| {
            let cur: Value =
                serde_json::from_str(&b.current_checkpoint.to_canonical_json().unwrap()).unwrap();
            let wit: Value =
                serde_json::from_str(&b.witnessed_checkpoint.to_canonical_json().unwrap()).unwrap();
            let inclusions: Vec<Value> = b
                .inclusions
                .iter()
                .map(|inc| {
                    json!({
                        "leafHash": inc.leaf_hash,
                        "leafIndex": inc.leaf_index,
                        "auditPath": inc.audit_path,
                    })
                })
                .collect();
            json!({
                "logId": b.log_id,
                "currentCheckpoint": cur,
                "witnessedCheckpoint": wit,
                "witnessConsistencyProof": b.witness_consistency_proof,
                "clientConsistencyProof": b.client_consistency_proof,
                "clientWitnessConsistencyProof": b.client_witness_consistency_proof,
                "inclusions": inclusions,
            })
        })
        .collect();
    json!({ "logs": logs })
}

pub(super) struct IdentityProofFixture {
    pub(super) user_id: String,
    keys: RootKeyMaterial,
    pub(super) base_json: Value,
    pub(super) leaf: TransparencyLeaf,
}

impl IdentityProofFixture {
    pub(super) fn new(user_id: &str, seed: u8) -> Self {
        let mut rng = TestRng(seed);
        let keys = gen_root_keys(&mut rng);
        let base_json = test_signed_root_identity_json(ORIGIN, user_id, &keys);
        let canonical = artifact_from_json(&base_json["rootIdentityPop"]).unwrap();
        let verified = verify_root_identity_pop(
            &canonical.json,
            &keys.signing_public_key,
            &keys.recovery_public_key,
            ORIGIN,
            Some(user_id),
        )
        .unwrap();
        let leaf = verified.to_transparency_leaf();
        Self {
            user_id: user_id.to_owned(),
            keys,
            base_json,
            leaf,
        }
    }

    pub(super) fn with_bundle(&self, bundle: &LogProofBundle) -> Value {
        let mut resp = self.base_json.clone();
        resp["transparencyProof"] = encode_proof_envelope(std::slice::from_ref(bundle));
        resp
    }

    pub(super) fn bundle_fingerprint(&self) -> String {
        user_identity_bundle_fingerprint(
            ORIGIN,
            &self.user_id,
            &self.keys.signing_public_key,
            &self.keys.recovery_public_key,
        )
    }
}

pub(super) fn has_pin(storage: &mut impl StoragePort, user_id: &str) -> bool {
    get_trusted_user_identity_pin(storage, ORIGIN, user_id)
        .unwrap()
        .is_some()
}

pub(super) fn assert_no_incidents(storage: &mut impl StoragePort) {
    assert_eq!(list_security_incidents(storage, 100).unwrap().len(), 0);
}

pub(super) fn pinned_sizes(storage: &mut impl StoragePort) -> (u64, u64) {
    let pin = get_transparency_log_pin(storage, GLOBAL_LOG)
        .unwrap()
        .unwrap();
    (
        pin.latest_seen_checkpoint.unsigned.tree_size,
        pin.latest_witnessed_checkpoint
            .as_ref()
            .unwrap()
            .unsigned
            .tree_size,
    )
}

pub(super) fn known_sizes_from_request(req: &HttpRequest) -> (u64, u64) {
    let raw = find_header(&req.headers, KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER)
        .expect("missing X-Tearleads-Known-Checkpoints header");
    let entries = parse_known_checkpoints_json(raw).expect("valid knownCheckpoints JSON");
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].log_id, GLOBAL_LOG);
    (entries[0].seen_tree_size, entries[0].witnessed_tree_size)
}

fn fetch_link(
    db: &mut NativeSqliteConnection,
    client: &mut SyncHttpClient<'_, ScriptedHttp, FixedClock>,
    user_id: &str,
    now_iso: &str,
) -> Result<TrustedUserIdentityPin, SyncError> {
    fetch_and_pin_user_identity(db, client, user_id, IdentityPinProvenance::Link, now_iso)
}

fn setup_two_user_log(
    seed: u8,
    alice_seed: u8,
    bob_seed: u8,
) -> (
    NativeSqliteConnection,
    EngineLogFixture,
    TransparencyTrustManifest,
    FixedClock,
    IdentityProofFixture,
    IdentityProofFixture,
    LogProofBundle,
    usize,
) {
    let (db, mut fx, manifest, clock) = setup_log(seed);
    let alice = IdentityProofFixture::new("alice", alice_seed);
    let bob = IdentityProofFixture::new("bob", bob_seed);
    let idx_a = fx.append(&alice.leaf);
    let b1 = fx.bundle((1, 1), (0, 0), now_unix(), &[idx_a], 1);
    let idx_b = fx.append(&bob.leaf);
    (db, fx, manifest, clock, alice, bob, b1, idx_b)
}

#[test]
fn identity_fetch_sends_known_checkpoints_and_advances_pins_atomically() {
    let (mut db, fx, manifest, clock, alice, bob, b1, idx_b) = setup_two_user_log(0x11, 101, 102);
    let b2 = fx.bundle((2, 2), (1, 1), now_unix(), &[idx_b], 2);

    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &alice.with_bundle(&b1)),
        json_resp(200, &bob.with_bundle(&b2)),
    ]);
    {
        let mut client = authed_client(&mut http, &clock);
        client.set_transparency_manifest(Some(manifest));
        assert_eq!(
            fetch_link(&mut db, &mut client, "alice", NOW_ISO)
                .unwrap()
                .user_id,
            "alice"
        );
        assert!(has_pin(&mut db, "alice"));
        assert_eq!(pinned_sizes(&mut db), (1, 1));
        assert_eq!(
            fetch_link(&mut db, &mut client, "bob", NOW_ISO)
                .unwrap()
                .user_id,
            "bob"
        );
        assert_eq!(pinned_sizes(&mut db), (2, 2));
    }
    assert_eq!(known_sizes_from_request(&http.seen[0]), (0, 0));
    assert_eq!(known_sizes_from_request(&http.seen[1]), (1, 1));
    assert_no_incidents(&mut db);
}

#[test]
fn identity_fetch_refuses_missing_null_malformed_wrong_leaf_and_bad_witness_proofs() {
    let (mut db, mut fx, manifest, clock) = setup_log(0x12);
    let alice = IdentityProofFixture::new("alice", 103);
    let bob = IdentityProofFixture::new("bob", 104);
    let idx_bob = fx.append(&bob.leaf);
    let bob_only_bundle = fx.bundle((1, 1), (0, 0), now_unix(), &[idx_bob], 1);

    let flip_first = |s: &mut String| {
        let repl = if s.starts_with('A') { "B" } else { "A" };
        s.replace_range(0..1, repl);
    };
    let idx_alice = fx.append(&alice.leaf);
    let mut bad_wit_bundle = fx.bundle((2, 2), (0, 0), now_unix(), &[idx_alice], 2);
    flip_first(&mut bad_wit_bundle.witnessed_checkpoint.witness_cosignatures[0].signature);
    let mut bad_log_sig = fx.bundle((2, 2), (0, 0), now_unix(), &[idx_alice], 2);
    flip_first(&mut bad_log_sig.current_checkpoint.signature);

    let mut null_proof = alice.base_json.clone();
    null_proof["transparencyProof"] = Value::Null;
    let mut empty_logs = alice.base_json.clone();
    empty_logs["transparencyProof"] = json!({ "logs": [] });

    let bad_cases = [
        (
            alice.base_json.clone(),
            KeyingVerificationCode::MissingDependency,
        ),
        (null_proof, KeyingVerificationCode::InvalidShape),
        (empty_logs, KeyingVerificationCode::MissingDependency),
        (
            alice.with_bundle(&bob_only_bundle),
            KeyingVerificationCode::MissingDependency,
        ),
        (
            alice.with_bundle(&bad_wit_bundle),
            KeyingVerificationCode::MissingDependency,
        ),
        (
            alice.with_bundle(&bad_log_sig),
            KeyingVerificationCode::SignatureMismatch,
        ),
    ];

    for (resp, expected_code) in bad_cases {
        let mut http = ScriptedHttp::new(vec![json_resp(200, &resp)]);
        let mut client = authed_client(&mut http, &clock);
        client.set_transparency_manifest(Some(manifest.clone()));
        let err = fetch_and_pin_user_identity_for_org(
            &mut db,
            &mut client,
            None,
            "alice",
            IdentityPinProvenance::Link,
            NOW_ISO,
        )
        .expect_err("bad transparency proof must refuse fail-closed");
        match err {
            SyncError::TransparencyProofRefused(refusal) => {
                assert_eq!(refusal.kind, KeyingRefusalKind::Verification(expected_code));
            }
            other => panic!("expected TransparencyProofRefused, got {other:?}"),
        }
        assert!(!has_pin(&mut db, "alice"));
        assert!(
            get_transparency_log_pin(&mut db, GLOBAL_LOG)
                .unwrap()
                .is_none()
        );
        assert_no_incidents(&mut db);
    }
}

#[test]
fn identity_fetch_detects_rollback_and_equivocation_and_persists_incident() {
    let (mut db, mut fx, manifest, clock) = setup_log(0x13);
    let mut fork_fx = EngineLogFixture::new(GLOBAL_LOG, [0x13; 32], "witness.alpha", [0x23; 32]);

    let alice = IdentityProofFixture::new("alice", 105);
    let bob = IdentityProofFixture::new("bob", 106);
    let carol = IdentityProofFixture::new("carol", 107);
    let idx_a = fx.append(&alice.leaf);
    let idx_b = fx.append(&bob.leaf);
    let _ = fork_fx.append(&alice.leaf);
    let idx_c_fork = fork_fx.append(&carol.leaf);
    assert_eq!(idx_b, 1);

    let valid_b2 = fx.bundle((2, 2), (0, 0), now_unix(), &[idx_a], 2);
    let rollback_b1 = fx.bundle((1, 1), (0, 0), now_unix(), &[idx_a], 1);
    let equiv_b2 = fork_fx.bundle((2, 2), (0, 0), now_unix(), &[idx_c_fork], 2);

    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &alice.with_bundle(&valid_b2)),
        json_resp(200, &bob.with_bundle(&rollback_b1)),
        json_resp(200, &carol.with_bundle(&equiv_b2)),
    ]);
    let mut client = authed_client(&mut http, &clock);
    client.set_transparency_manifest(Some(manifest));

    let _ = fetch_link(&mut db, &mut client, "alice", NOW_ISO).unwrap();
    for (uid, label) in [("bob", "rollback"), ("carol", "equivocation")] {
        let err = fetch_link(&mut db, &mut client, uid, NOW_ISO).expect_err(label);
        assert!(matches!(err, SyncError::TransparencySecurityViolation(_)));
        assert!(!has_pin(&mut db, uid));
    }

    let incidents = list_security_incidents(&mut db, 100).unwrap();
    let codes: Vec<&str> = incidents.iter().map(|i| i.code.as_str()).collect();
    assert!(codes.contains(&"rollback"), "missing rollback: {codes:?}");
    assert!(
        codes.contains(&"equivocation"),
        "missing equivocation: {codes:?}"
    );
    assert_eq!(pinned_sizes(&mut db), (2, 2));
}

#[test]
fn identity_fetch_refuses_expired_witness_while_advancing_monotonic_pins() {
    let (mut db, fx, manifest, clock, alice, bob, b1, idx_b) = setup_two_user_log(0x14, 108, 109);
    let b2_stale_witness = fx.bundle((2, 2), (1, 1), now_unix(), &[idx_b], 2);

    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &alice.with_bundle(&b1)),
        json_resp(200, &bob.with_bundle(&b2_stale_witness)),
    ]);
    let mut client = authed_client(&mut http, &clock);
    client.set_transparency_manifest(Some(manifest));

    let _ = fetch_link(&mut db, &mut client, "alice", NOW_ISO).unwrap();
    let err = fetch_link(&mut db, &mut client, "bob", LATER_EXPIRED_ISO)
        .expect_err("stale witness must fail closed");
    assert!(matches!(
        err,
        SyncError::TransparencyWitnessFreshnessExpired(_)
    ));
    assert!(!has_pin(&mut db, "bob"));
    assert_eq!(pinned_sizes(&mut db), (2, 2));
    assert_no_incidents(&mut db);
}

fn assert_step_get_known(
    step: &mut UserIdentityReadStep,
    db: &mut NativeSqliteConnection,
    incoming: Option<Result<Value, SyncError>>,
    expected_known: (u64, u64),
) {
    let progress = step.step(db, ORIGIN, NOW_ISO, incoming).unwrap();
    assert!(
        matches!(progress, VerifiedReadProgress::Get(ref path) if path == "/auth/user-identity/bob")
    );
    let parsed = parse_known_checkpoints_json(&step.request_headers()[0].value).unwrap();
    assert_eq!(
        (parsed[0].seen_tree_size, parsed[0].witnessed_tree_size),
        expected_known
    );
}

#[test]
fn identity_read_step_recaptures_and_retries_on_concurrent_pin_advance() {
    let (mut db, fx, manifest, _, alice, bob, b1, idx_b) = setup_two_user_log(0x15, 110, 111);
    let b2_from_zero = fx.bundle((2, 2), (0, 0), now_unix(), &[idx_b], 2);
    let b2_from_one = fx.bundle((2, 2), (1, 1), now_unix(), &[idx_b], 2);

    let mut step = UserIdentityReadStep::new(
        "bob",
        IdentityPinProvenance::Link,
        ExpectedUserIdentityFingerprints::default(),
    )
    .with_transparency_manifest(Some(manifest.clone()));
    assert!(step.manages_own_savepoint());

    assert_step_get_known(&mut step, &mut db, None, (0, 0));

    let captured =
        capture_expected_transparency_pins(&mut db, &manifest, &[TransparencyLogScope::Global])
            .unwrap();
    enforce_single(
        &mut db,
        &manifest,
        &captured,
        b1,
        &alice.leaf,
        TransparencyVerificationPolicy::default(),
        now_unix(),
    )
    .unwrap();

    assert_step_get_known(
        &mut step,
        &mut db,
        Some(Ok(bob.with_bundle(&b2_from_zero))),
        (1, 1),
    );

    let p3 = step
        .step(
            &mut db,
            ORIGIN,
            NOW_ISO,
            Some(Ok(bob.with_bundle(&b2_from_one))),
        )
        .unwrap();
    assert!(matches!(p3, VerifiedReadProgress::Done(pin) if pin.user_id == "bob"));
    assert!(has_pin(&mut db, "bob"));
    assert_eq!(pinned_sizes(&mut db), (2, 2));
    assert_no_incidents(&mut db);
}
