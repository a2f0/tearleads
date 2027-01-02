#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::sync::Arc;

use tearleads_client::ports::{SqlQuery, SqlValue};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::transparency_pins::{
    get_transparency_log_pin, list_transparency_log_pins,
};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::encode_lower_hex;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::KeyingVerificationCode;
use tearleads_core::keying::enums::ManagedPrincipalKind;
use tearleads_core::transparency::{
    LogProofBundle, PrincipalPolicyHeadLeaf, RootIdentityPopLeaf, TransparencyDeploymentTier,
    TransparencyLeaf, TransparencyProofEnvelope, TransparencyTrustManifest,
    TransparencyVerificationPolicy, encode_transparency_proof_envelope_json,
};
use tearleads_sqlite::NativeSqliteConnection;

use crate::backup::IncidentRecordingOutcome;
use crate::sync::SyncError;
use crate::transparency::{
    CapturedTransparencyPins, TransparencyEnforcementContext, TransparencyEnforcementError,
    TransparencyEnforcementOutcome, TransparencyLogScope, capture_all_manifest_transparency_pins,
    capture_expected_transparency_pins, enforce_transparency_proof_and_commit,
    enforce_transparency_proof_with_commit,
};
use tearleads_core::transparency::test_log::TestLog;

pub(crate) const GLOBAL_LOG: &str = "transparency.tearleads.com/v1/staging";
pub(crate) const SHARD_LOG: &str = "transparency.tearleads.com/v1/staging/shards/org-alpha";
const TRUST_DOMAIN: &str = "https://api.tearleads.test";
const NOW_ISO: &str = "2026-12-29T12:00:00.000Z";

/// A log whose proofs carry the leaf, as those of the API do.
pub(crate) fn wire_log(log_id: &str, key_seed: u8, witness: (&str, u8)) -> TestLog {
    let mut log = TestLog::new(log_id, key_seed, &[witness]);
    log.shows_leaves = true;
    log
}

/// The deployment-wide log, with one witness.
pub(crate) fn global_log(key_seed: u8, witness_seed: u8) -> TestLog {
    wire_log(GLOBAL_LOG, key_seed, ("w1.tearleads.com/v1", witness_seed))
}

/// The deployment-wide log with one leaf per user, `u0` onwards, and a manifest that
/// trusts only it.
pub(crate) fn global_log_with_users<const N: usize>(
    key_seed: u8,
    witness_seed: u8,
    user_seeds: [u8; N],
) -> (TestLog, TransparencyTrustManifest, [TransparencyLeaf; N]) {
    let mut log = global_log(key_seed, witness_seed);
    let leaves = std::array::from_fn(|i| user_leaf(&format!("u{i}"), user_seeds[i]));
    for leaf in &leaves {
        log.append(leaf);
    }
    let manifest = make_manifest(&log, None);
    (log, manifest, leaves)
}

/// The deployment-wide log of the wire tests, and a manifest that trusts only it.
pub(crate) fn trusted_log(
    key_seed: u8,
    witness_seed: u8,
) -> (TestLog, Arc<TransparencyTrustManifest>) {
    let log = wire_log(GLOBAL_LOG, key_seed, ("wit-1", witness_seed));
    let manifest = Arc::new(make_manifest(&log, None));
    (log, manifest)
}

/// The log of the organization `org-alpha`, with one witness.
pub(crate) fn shard_log(key_seed: u8, witness_seed: u8) -> TestLog {
    wire_log(SHARD_LOG, key_seed, ("w2.tearleads.com/v1", witness_seed))
}

/// The newest size that is pinned for the log `log_id`.
pub(crate) fn pinned_size(db: &mut NativeSqliteConnection, log_id: &str) -> u64 {
    let pin = get_transparency_log_pin(db, log_id).unwrap().unwrap();
    pin.latest_seen_checkpoint.unsigned.tree_size
}

/// The `transparencyProof` with one bundle.
pub(crate) fn bundle_proof(bundle: LogProofBundle) -> serde_json::Value {
    envelope_to_json(&TransparencyProofEnvelope { logs: vec![bundle] })
}

pub(crate) fn envelope_to_json(env: &TransparencyProofEnvelope) -> serde_json::Value {
    serde_json::from_str(&encode_transparency_proof_envelope_json(env).unwrap()).unwrap()
}

pub(crate) fn open_db() -> NativeSqliteConnection {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_700_000_000_000).unwrap();
    db
}

pub(crate) fn user_leaf(id: &str, seed: u8) -> TransparencyLeaf {
    let hex = encode_lower_hex(&sha256_bytes(&[seed]));
    TransparencyLeaf::RootIdentityPop(RootIdentityPopLeaf {
        user_id: id.to_owned(),
        root_signing_key_fingerprint: hex.clone(),
        root_recovery_key_fingerprint: hex.clone(),
        identity_bundle_fingerprint: hex.clone(),
        statement_hash: hex,
    })
}

fn org_leaf(org_id: &str, version: u64, seed: u8) -> TransparencyLeaf {
    let hex = encode_lower_hex(&sha256_bytes(&[seed]));
    TransparencyLeaf::PrincipalPolicyHead(PrincipalPolicyHeadLeaf {
        organization_id: org_id.to_owned(),
        principal_type: ManagedPrincipalKind::Organization,
        principal_id: org_id.to_owned(),
        policy_version: version,
        key_epoch: 1,
        state_hash: hex.clone(),
        key_fingerprint: hex,
        prev_hash: if version == 1 {
            None
        } else {
            Some(encode_lower_hex(&sha256_bytes(&[seed.wrapping_sub(1)])))
        },
    })
}

pub(crate) fn make_manifest(
    global: &TestLog,
    shard: Option<&TestLog>,
) -> TransparencyTrustManifest {
    let shards: Vec<_> = shard.map(|log| ("org-alpha", log)).into_iter().collect();
    global.manifest(TransparencyDeploymentTier::Staging, &shards)
}

pub(crate) fn make_ctx<'a>(
    manifest: &'a TransparencyTrustManifest,
    captured: &'a CapturedTransparencyPins,
    envelope: &'a TransparencyProofEnvelope,
    required_leaves: &'a [TransparencyLeaf],
    policy: TransparencyVerificationPolicy,
    now_unix_seconds: u64,
) -> TransparencyEnforcementContext<'a> {
    TransparencyEnforcementContext {
        manifest,
        captured,
        envelope,
        required_leaves,
        required_log_ids: &[],
        policy,
        trust_domain: Some(TRUST_DOMAIN),
        operation: "sync.test",
        organization_id: None,
        now_unix_seconds,
        now_iso: NOW_ISO,
    }
}

pub(crate) fn enforce_single(
    db: &mut NativeSqliteConnection,
    manifest: &TransparencyTrustManifest,
    captured: &CapturedTransparencyPins,
    bundle: LogProofBundle,
    leaf: &TransparencyLeaf,
    policy: TransparencyVerificationPolicy,
    now_unix_seconds: u64,
) -> Result<TransparencyEnforcementOutcome<()>, TransparencyEnforcementError> {
    let env = TransparencyProofEnvelope { logs: vec![bundle] };
    let ctx = make_ctx(
        manifest,
        captured,
        &env,
        std::slice::from_ref(leaf),
        policy,
        now_unix_seconds,
    );
    enforce_transparency_proof_and_commit(db, &ctx)
}

/// Captures the pins, enforces `bundle` under the default policy, and expects a commit.
#[track_caller]
pub(crate) fn commit_bundle(
    db: &mut NativeSqliteConnection,
    manifest: &TransparencyTrustManifest,
    bundle: LogProofBundle,
    leaf: &TransparencyLeaf,
    now_unix_seconds: u64,
) {
    let captured = capture_all_manifest_transparency_pins(db, manifest).unwrap();
    let policy = TransparencyVerificationPolicy::default();
    let outcome = enforce_single(
        db,
        manifest,
        &captured,
        bundle,
        leaf,
        policy,
        now_unix_seconds,
    );
    assert!(matches!(
        outcome.unwrap(),
        TransparencyEnforcementOutcome::Committed { .. }
    ));
}

#[test]
fn multi_log_enforce_commits_atomically_and_rolls_back_on_caller_failure() {
    let mut db = open_db();
    let mut global_fx = global_log(0x11, 0x21);
    let mut shard_fx = shard_log(0x12, 0x22);
    let u0 = user_leaf("alice", 1);
    let o0 = org_leaf("org-alpha", 1, 2);
    global_fx.append(&u0);
    shard_fx.append(&o0);
    let manifest = make_manifest(&global_fx, Some(&shard_fx));

    let captured = capture_expected_transparency_pins(
        &mut db,
        &manifest,
        &[
            TransparencyLogScope::Global,
            TransparencyLogScope::Organization("org-alpha".to_owned()),
        ],
    )
    .unwrap();
    assert_eq!(captured.known_checkpoints().len(), 2);

    let env = TransparencyProofEnvelope {
        logs: vec![
            global_fx.bundle((1, 1), (0, 0), 1_000, &[0]),
            shard_fx.bundle((1, 1), (0, 0), 1_000, &[0]),
        ],
    };
    let leaves = vec![u0, o0];
    let ctx = make_ctx(
        &manifest,
        &captured,
        &env,
        &leaves,
        TransparencyVerificationPolicy::default(),
        1_050,
    );

    let err = enforce_transparency_proof_with_commit(&mut db, &ctx, |tx, _| {
        let _ = tx.exec(&SqlQuery {
            sql: r#"INSERT INTO "superseded_container_bindings" (container_id, organization_id, superseded_at) VALUES ('ctr-abort', 'org-alpha', ?1)"#.to_owned(),
            bindings: vec![SqlValue::Text(NOW_ISO.to_owned())],
        })?;
        Err::<(), _>(SyncError::protocol("simulated caller failure"))
    })
    .unwrap_err();
    assert!(matches!(err, TransparencyEnforcementError::CommitFailed(_)));
    assert_eq!(list_transparency_log_pins(&mut db).unwrap(), []);
    assert_eq!(list_security_incidents(&mut db, 10).unwrap(), []);

    let TransparencyEnforcementOutcome::Committed { verified, value } =
        enforce_transparency_proof_with_commit(&mut db, &ctx, |_, v| Ok(v.verified_leaves.len()))
            .unwrap()
    else {
        panic!("expected Committed");
    };
    assert_eq!(value, 2);
    assert_eq!(verified.pins.len(), 2);
    assert_eq!(verified.degraded_log_ids, Vec::<String>::new());
    assert_eq!(list_transparency_log_pins(&mut db).unwrap().len(), 2);
}

#[test]
fn rollback_equivocation_and_bad_consistency_record_durable_security_incidents() {
    let mut db = open_db();
    let (fx, manifest, [l0, l1, l2]) = global_log_with_users(0x13, 0x23, [10, 11, 12]);

    let init_cap = capture_all_manifest_transparency_pins(&mut db, &manifest).unwrap();
    let init_env = TransparencyProofEnvelope {
        logs: vec![fx.bundle((2, 2), (0, 0), 1_000, &[0, 1])],
    };
    let init_leaves = vec![l0.clone(), l1];
    let init_ctx = make_ctx(
        &manifest,
        &init_cap,
        &init_env,
        &init_leaves,
        TransparencyVerificationPolicy::default(),
        1_050,
    );
    assert!(matches!(
        enforce_transparency_proof_and_commit(&mut db, &init_ctx).unwrap(),
        TransparencyEnforcementOutcome::Committed { .. }
    ));

    let pinned_cap = capture_all_manifest_transparency_pins(&mut db, &manifest).unwrap();
    let mut eq_bundle = fx.bundle((2, 2), (2, 2), 1_100, &[0]);
    eq_bundle.current_checkpoint = fx.checkpoint(2, Some(encode_lower_hex(&[0xbb; 32])), None);
    let mut bad_cons = fx.bundle((3, 3), (2, 2), 1_100, &[2]);
    bad_cons.client_consistency_proof[0] = encode_lower_hex(&[0xff; 32]);

    for (env, leaf, want_code) in [
        (
            TransparencyProofEnvelope {
                logs: vec![fx.bundle((1, 1), (0, 0), 1_100, &[0])],
            },
            &l0,
            KeyingVerificationCode::Rollback,
        ),
        (
            TransparencyProofEnvelope {
                logs: vec![eq_bundle],
            },
            &l0,
            KeyingVerificationCode::Equivocation,
        ),
        (
            TransparencyProofEnvelope {
                logs: vec![bad_cons],
            },
            &l2,
            KeyingVerificationCode::HashMismatch,
        ),
    ] {
        let ctx = make_ctx(
            &manifest,
            &pinned_cap,
            &env,
            std::slice::from_ref(leaf),
            TransparencyVerificationPolicy::default(),
            1_150,
        );
        let TransparencyEnforcementError::SecurityViolation { incident, .. } =
            enforce_transparency_proof_and_commit(&mut db, &ctx).unwrap_err()
        else {
            panic!("expected SecurityViolation for {want_code:?}");
        };
        assert_eq!(incident.code, want_code);
        assert!(incident.evidence_hashes.contains_key("durableSeenLogRoot"));
        assert!(
            incident
                .evidence_hashes
                .contains_key("durableWitnessedLogRoot")
        );
        assert!(matches!(
            incident.incident_recording,
            IncidentRecordingOutcome::Recorded { .. }
        ));
    }

    let pin = get_transparency_log_pin(&mut db, GLOBAL_LOG)
        .unwrap()
        .unwrap();
    assert_eq!(pin.latest_seen_checkpoint.unsigned.tree_size, 2);
    assert_eq!(list_security_incidents(&mut db, 10).unwrap().len(), 3);
}

#[test]
fn cas_security_violation_preserved_with_failed_recording_when_savepoint_rollback_aborts() {
    let mut db = open_db();
    let (fx, manifest, [l0, l1]) = global_log_with_users(0x59, 0x69, [81, 82]);
    let policy = TransparencyVerificationPolicy::default();

    commit_bundle(
        &mut db,
        &manifest,
        fx.bundle((1, 1), (0, 0), 1_000, &[0]),
        &l0,
        1_050,
    );
    let stale_cap1 = capture_all_manifest_transparency_pins(&mut db, &manifest).unwrap();
    let b2 = fx.bundle((2, 2), (1, 1), 1_060, &[1]);
    assert!(matches!(
        enforce_single(&mut db, &manifest, &stale_cap1, b2, &l1, policy, 1_070).unwrap(),
        TransparencyEnforcementOutcome::Committed { .. }
    ));

    let mut fork2 = fx.bundle((2, 2), (1, 1), 1_080, &[1]);
    let forked_map_root = Some(encode_lower_hex(&[0xab; 32]));
    fork2.current_checkpoint = fx.checkpoint(2, forked_map_root.clone(), None);
    fork2.witnessed_checkpoint = fx.checkpoint(2, forked_map_root, Some(1_080));
    let env = TransparencyProofEnvelope { logs: vec![fork2] };
    let ctx = make_ctx(
        &manifest,
        &stale_cap1,
        &env,
        std::slice::from_ref(&l1),
        policy,
        1_100,
    );
    let mut failing =
        super::transparency_enforce_concurrency_tests::FailRollbackStorage { inner: &mut db };
    let TransparencyEnforcementError::SecurityViolation { incident, .. } =
        enforce_transparency_proof_and_commit(&mut failing, &ctx).unwrap_err()
    else {
        panic!("expected SecurityViolation preserved even when savepoint rollback aborts");
    };
    assert_eq!(incident.code, KeyingVerificationCode::Equivocation);
    assert_eq!(
        incident
            .evidence_hashes
            .get("durablePinReadStatus")
            .map(String::as_str),
        Some("savepoint_rollback_aborted")
    );
    assert!(matches!(
        incident.incident_recording,
        IncidentRecordingOutcome::Failed(_)
    ));
}
