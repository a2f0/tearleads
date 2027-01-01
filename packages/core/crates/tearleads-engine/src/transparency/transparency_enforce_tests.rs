#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;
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
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_core::transparency::{
    Digest, GenesisSnapshotAnchor, LogProofBundle, PinnedWitnessKey, PrincipalPolicyHeadLeaf,
    RootIdentityPopLeaf, SignedTransparencyCheckpoint, TRANSPARENCY_TRUST_MANIFEST_VERSION,
    TransparencyDeploymentTier, TransparencyInclusionProofEntry, TransparencyLeaf,
    TransparencyProofEnvelope, TransparencyTrustManifest, TransparencyVerificationPolicy,
    TrustedTransparencyLog, UnsignedTransparencyCheckpoint, WitnessCosignatureAlgorithm,
    ed25519_public_key_from_seed, rfc6962_create_consistency_proof, rfc6962_create_inclusion_proof,
    rfc6962_leaf_hash, rfc6962_merkle_root, sign_transparency_checkpoint,
    sign_witness_cosignature_ed25519,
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

pub(crate) const GLOBAL_LOG: &str = "transparency.tearleads.com/v1/staging";
pub(crate) const SHARD_LOG: &str = "transparency.tearleads.com/v1/staging/shards/org-alpha";
const TRUST_DOMAIN: &str = "https://api.tearleads.test";
const NOW_ISO: &str = "2026-12-29T12:00:00.000Z";

pub(crate) struct EngineLogFixture {
    pub(crate) log: TrustedTransparencyLog,
    sk: Vec<u8>,
    witness_id: &'static str,
    witness_seed: [u8; 32],
    leaf_hashes: Vec<Digest>,
    leaf_jsons: Vec<String>,
}

impl EngineLogFixture {
    pub(crate) fn new(
        log_id: &str,
        key_seed: [u8; 32],
        witness_id: &'static str,
        witness_seed: [u8; 32],
    ) -> Self {
        let (pk, sk) = ml_dsa87_keygen(&key_seed).unwrap();
        let witness = PinnedWitnessKey {
            witness_id: witness_id.to_owned(),
            algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
            public_key: ed25519_public_key_from_seed(&witness_seed).to_vec(),
        };
        Self {
            log: TrustedTransparencyLog {
                log_id: log_id.to_owned(),
                log_ml_dsa87_public_key: pk,
                c2sp_ed25519_public_key: None,
                genesis_anchor: GenesisSnapshotAnchor::greenfield(),
                witnesses: vec![witness],
                required_witnesses: 1,
                max_colluding_faults: 0,
            },
            sk,
            witness_id,
            witness_seed,
            leaf_hashes: Vec::new(),
            leaf_jsons: Vec::new(),
        }
    }

    /// The deployment-wide log, with one witness.
    pub(crate) fn global(key_seed: u8, witness_seed: u8) -> Self {
        Self::new(
            GLOBAL_LOG,
            [key_seed; 32],
            "w1.tearleads.com/v1",
            [witness_seed; 32],
        )
    }

    /// The deployment-wide log with one leaf per user, `u0` onwards, and a manifest
    /// that trusts only it.
    pub(crate) fn global_with_users<const N: usize>(
        key_seed: u8,
        witness_seed: u8,
        user_seeds: [u8; N],
    ) -> (Self, TransparencyTrustManifest, [TransparencyLeaf; N]) {
        let mut fx = Self::global(key_seed, witness_seed);
        let leaves = std::array::from_fn(|i| user_leaf(&format!("u{i}"), user_seeds[i]));
        for leaf in &leaves {
            fx.append(leaf);
        }
        let manifest = make_manifest(&fx, None);
        (fx, manifest, leaves)
    }

    /// The deployment-wide log of the wire tests, and a manifest that trusts only it.
    pub(crate) fn trusted(
        key_seed: u8,
        witness_seed: u8,
    ) -> (Self, Arc<TransparencyTrustManifest>) {
        let fx = Self::new(GLOBAL_LOG, [key_seed; 32], "wit-1", [witness_seed; 32]);
        let manifest = Arc::new(make_manifest(&fx, None));
        (fx, manifest)
    }

    /// The log of the organization `org-alpha`, with one witness.
    pub(crate) fn shard(key_seed: u8, witness_seed: u8) -> Self {
        Self::new(
            SHARD_LOG,
            [key_seed; 32],
            "w2.tearleads.com/v1",
            [witness_seed; 32],
        )
    }

    pub(crate) fn append(&mut self, leaf: &TransparencyLeaf) -> usize {
        let frame = leaf.canonical_frame_bytes().unwrap();
        let payload_json = tearleads_core::keying::canonical_text(leaf.draft()).unwrap();
        self.leaf_hashes.push(rfc6962_leaf_hash(&frame));
        self.leaf_jsons.push(payload_json);
        self.leaf_hashes.len() - 1
    }

    pub(crate) fn tree_size(&self) -> usize {
        self.leaf_hashes.len()
    }

    pub(crate) fn checkpoint(
        &self,
        tree_size: usize,
        map_root: Option<String>,
        witness_ts: Option<u64>,
    ) -> SignedTransparencyCheckpoint {
        let root = rfc6962_merkle_root(&self.leaf_hashes[..tree_size]);
        let unsigned = UnsignedTransparencyCheckpoint {
            log_id: self.log.log_id.clone(),
            tree_size: u64::try_from(tree_size).unwrap(),
            log_root: encode_lower_hex(&root),
            map_root,
            issued_at: NOW_ISO.to_owned(),
            log_key_fingerprint: self.log.log_key_fingerprint(),
        };
        let note_body = unsigned.to_c2sp_note_body().unwrap();
        let mut signed = sign_transparency_checkpoint(unsigned, &self.sk, &[], true, None).unwrap();
        if let Some(ts) = witness_ts {
            let cosig = sign_witness_cosignature_ed25519(
                self.witness_id,
                &self.witness_seed,
                &note_body,
                ts,
            )
            .unwrap();
            signed.witness_cosignatures.push(cosig);
        }
        signed
    }

    pub(crate) fn bundle(
        &self,
        sizes: (usize, usize),
        prev: (usize, usize),
        wit_ts: u64,
        leaf_indices: &[usize],
        inc_tree_size: usize,
    ) -> LogProofBundle {
        let (seen_size, wit_size) = sizes;
        let (prev_seen, prev_wit) = prev;
        let consistency = |prev: usize, curr: usize| -> Vec<String> {
            if prev == 0 || prev == curr {
                return Vec::new();
            }
            rfc6962_create_consistency_proof(
                &self.leaf_hashes[..curr],
                u64::try_from(prev).unwrap(),
            )
            .unwrap()
            .iter()
            .map(|d| encode_lower_hex(d))
            .collect()
        };
        let inclusions = leaf_indices
            .iter()
            .map(|&idx| {
                let path = rfc6962_create_inclusion_proof(
                    &self.leaf_hashes[..inc_tree_size],
                    u64::try_from(idx).unwrap(),
                )
                .unwrap();
                TransparencyInclusionProofEntry {
                    leaf_hash: encode_lower_hex(&self.leaf_hashes[idx]),
                    leaf_index: u64::try_from(idx).unwrap(),
                    audit_path: path.iter().map(|d| encode_lower_hex(d)).collect(),
                    canonical_leaf_json: Some(self.leaf_jsons[idx].clone()),
                }
            })
            .collect();
        LogProofBundle {
            log_id: self.log.log_id.clone(),
            current_checkpoint: self.checkpoint(seen_size, None, None),
            witnessed_checkpoint: self.checkpoint(wit_size, None, Some(wit_ts)),
            witness_consistency_proof: consistency(wit_size, seen_size),
            client_consistency_proof: consistency(prev_seen, seen_size),
            client_witness_consistency_proof: consistency(prev_wit, wit_size),
            inclusions,
        }
    }

    pub(crate) fn inclusion_proof_hex(
        &self,
        tree_size: usize,
        idx: usize,
    ) -> (String, u64, Vec<String>) {
        let path = rfc6962_create_inclusion_proof(
            &self.leaf_hashes[..tree_size],
            u64::try_from(idx).unwrap(),
        )
        .unwrap();
        (
            encode_lower_hex(&self.leaf_hashes[idx]),
            u64::try_from(idx).unwrap(),
            path.iter().map(|d| encode_lower_hex(d)).collect(),
        )
    }

    pub(crate) fn consistency_proof_hex(&self, first: usize, second: usize) -> Vec<String> {
        if first == 0 || first == second {
            return Vec::new();
        }
        rfc6962_create_consistency_proof(&self.leaf_hashes[..second], u64::try_from(first).unwrap())
            .unwrap()
            .iter()
            .map(|d| encode_lower_hex(d))
            .collect()
    }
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
    let logs: Vec<serde_json::Value> = env
        .logs
        .iter()
        .map(|b| {
            let cur: serde_json::Value =
                serde_json::from_str(&b.current_checkpoint.to_canonical_json().unwrap()).unwrap();
            let wit: serde_json::Value =
                serde_json::from_str(&b.witnessed_checkpoint.to_canonical_json().unwrap()).unwrap();
            let inclusions: Vec<serde_json::Value> = b
                .inclusions
                .iter()
                .map(|inc| {
                    let mut obj = serde_json::json!({
                        "leafHash": inc.leaf_hash,
                        "leafIndex": inc.leaf_index,
                        "auditPath": inc.audit_path,
                    });
                    if let Some(ref raw) = inc.canonical_leaf_json {
                        obj["canonicalLeafJson"] = serde_json::Value::String(raw.clone());
                    }
                    obj
                })
                .collect();
            serde_json::json!({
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
    serde_json::json!({ "logs": logs })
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
    global_fx: &EngineLogFixture,
    shard_fx: Option<&EngineLogFixture>,
) -> TransparencyTrustManifest {
    let mut org_shards = BTreeMap::new();
    if let Some(shard) = shard_fx {
        let _ = org_shards.insert("org-alpha".to_owned(), shard.log.clone());
    }
    TransparencyTrustManifest {
        version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
        tier: TransparencyDeploymentTier::Staging,
        global_log: global_fx.log.clone(),
        org_shards,
    }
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
    let mut global_fx = EngineLogFixture::global(0x11, 0x21);
    let mut shard_fx = EngineLogFixture::shard(0x12, 0x22);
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
            global_fx.bundle((1, 1), (0, 0), 1_000, &[0], 1),
            shard_fx.bundle((1, 1), (0, 0), 1_000, &[0], 1),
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
    let (fx, manifest, [l0, l1, l2]) =
        EngineLogFixture::global_with_users(0x13, 0x23, [10, 11, 12]);

    let init_cap = capture_all_manifest_transparency_pins(&mut db, &manifest).unwrap();
    let init_env = TransparencyProofEnvelope {
        logs: vec![fx.bundle((2, 2), (0, 0), 1_000, &[0, 1], 2)],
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
    let mut eq_bundle = fx.bundle((2, 2), (2, 2), 1_100, &[0], 2);
    eq_bundle.current_checkpoint = fx.checkpoint(2, Some(encode_lower_hex(&[0xbb; 32])), None);
    let mut bad_cons = fx.bundle((3, 3), (2, 2), 1_100, &[2], 3);
    bad_cons.client_consistency_proof[0] = encode_lower_hex(&[0xff; 32]);

    for (env, leaf, want_code) in [
        (
            TransparencyProofEnvelope {
                logs: vec![fx.bundle((1, 1), (0, 0), 1_100, &[0], 1)],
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
    let (fx, manifest, [l0, l1]) = EngineLogFixture::global_with_users(0x59, 0x69, [81, 82]);
    let policy = TransparencyVerificationPolicy::default();

    commit_bundle(
        &mut db,
        &manifest,
        fx.bundle((1, 1), (0, 0), 1_000, &[0], 1),
        &l0,
        1_050,
    );
    let stale_cap1 = capture_all_manifest_transparency_pins(&mut db, &manifest).unwrap();
    let b2 = fx.bundle((2, 2), (1, 1), 1_060, &[1], 2);
    assert!(matches!(
        enforce_single(&mut db, &manifest, &stale_cap1, b2, &l1, policy, 1_070).unwrap(),
        TransparencyEnforcementOutcome::Committed { .. }
    ));

    let mut fork2 = fx.bundle((2, 2), (1, 1), 1_080, &[1], 2);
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
