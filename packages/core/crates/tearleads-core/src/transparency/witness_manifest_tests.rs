//! Witness quorum intersection & freshness refusal matrix, bounded
//! `unwitnessed_checkpoints` queue coalescing, and trust-manifest
//! scope-to-`logId` routing tests (`#3771` Gate 2 Slice 1b).

use std::collections::BTreeMap;

use super::checkpoint_tests::{
    KAT_LOG_NAME, KAT_TS, ml_dsa_pair, prod_log_fixture, sign_prod_checkpoint,
};
use super::kat_tests::hex64;
use super::lineage_tests::{assert_refused, manifest_leaf};
use super::*;
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::keying::KeyingVerificationCode;

#[test]
fn witness_quorum_enforces_intersection_distinctness_skew_and_freshness() {
    validate_quorum_intersection(1, 1, 0).unwrap();
    validate_quorum_intersection(3, 4, 1).unwrap();
    for (m, n, f) in [(0, 1, 0), (2, 1, 0), (2, 3, 1), (2, 4, 1)] {
        assert_refused(
            validate_quorum_intersection(m, n, f),
            KeyingVerificationCode::InvalidShape,
        );
    }

    let fixture = prod_log_fixture();
    let mut signed = sign_prod_checkpoint(&fixture, 7, hex64('7'), true);
    let (log, witness_seeds) = (fixture.log, fixture.witness_seeds);
    let note_body = signed.unsigned.to_c2sp_note_body().unwrap();
    let now = KAT_TS + 1_000;

    // 3 duplicates from witness 1 + 1 unpinned witness cannot satisfy 3-of-4 quorum.
    let w0_a =
        sign_witness_cosignature_ed25519(&witness_seeds[0].1, &witness_seeds[0].0, &note_body, now)
            .unwrap();
    let w0_b = sign_witness_cosignature_ed25519(
        &witness_seeds[0].1,
        &witness_seeds[0].0,
        &note_body,
        now - 10,
    )
    .unwrap();
    let rogue =
        sign_witness_cosignature_ed25519("rogue.example/w", &[0x99; 32], &note_body, now).unwrap();
    signed.witness_cosignatures = vec![w0_a.clone(), w0_b, w0_a.clone(), rogue];
    assert_refused(
        log.verify_witnessed_checkpoint(&signed, now),
        KeyingVerificationCode::MissingDependency,
    );

    // Witness with future timestamp beyond MAX_CLOCK_SKEW (301s ahead) is excluded.
    let w1_future = sign_witness_cosignature_ed25519(
        &witness_seeds[1].1,
        &witness_seeds[1].0,
        &note_body,
        now + MAX_CLOCK_SKEW_SECONDS + 1,
    )
    .unwrap();
    let w2_ok = sign_witness_cosignature_ed25519(
        &witness_seeds[2].1,
        &witness_seeds[2].0,
        &note_body,
        now - 60,
    )
    .unwrap();
    signed.witness_cosignatures = vec![w0_a.clone(), w1_future, w2_ok.clone()];
    assert_refused(
        log.verify_witnessed_checkpoint(&signed, now),
        KeyingVerificationCode::MissingDependency,
    );

    // One colluding witness with age 0s cannot rescue 2 stale witnesses at 1200s (> 900s).
    let w1_stale = sign_witness_cosignature_ed25519(
        &witness_seeds[1].1,
        &witness_seeds[1].0,
        &note_body,
        now - 1_200,
    )
    .unwrap();
    let w3_stale = sign_witness_cosignature_ed25519(
        &witness_seeds[3].1,
        &witness_seeds[3].0,
        &note_body,
        now - 1_500,
    )
    .unwrap();
    signed.witness_cosignatures = vec![w0_a, w1_stale, w2_ok, w3_stale];
    let (_, quorum) = log.verify_witnessed_checkpoint(&signed, now).unwrap();
    assert_eq!(quorum.verified_witnesses.len(), 4);
    assert_eq!(quorum.quorum_cosignature_age_seconds, 1_200);
    assert!(matches!(
        evaluate_transparency_freshness(
            quorum.quorum_cosignature_age_seconds,
            &UnwitnessedCheckpointQueue::new(),
            now,
        ),
        TransparencyFreshnessStatus::Degraded {
            effective_lag_seconds: 1_200,
            ..
        }
    ));
}

#[test]
fn witness_at_exact_max_clock_skew_boundary_is_accepted() {
    let fixture = prod_log_fixture();
    let mut signed = sign_prod_checkpoint(&fixture, 7, hex64('7'), true);
    let note_body = signed.unsigned.to_c2sp_note_body().unwrap();
    let now = KAT_TS + 2_000;
    let sign_at = |idx: usize, ts: u64| {
        sign_witness_cosignature_ed25519(
            &fixture.witness_seeds[idx].1,
            &fixture.witness_seeds[idx].0,
            &note_body,
            ts,
        )
        .unwrap()
    };
    signed.witness_cosignatures = vec![
        sign_at(0, now - 30),
        sign_at(1, now + MAX_CLOCK_SKEW_SECONDS),
        sign_at(2, now - 60),
    ];
    let (_, quorum) = fixture
        .log
        .verify_witnessed_checkpoint(&signed, now)
        .unwrap();
    assert_eq!(quorum.verified_witnesses.len(), 3);
    assert_eq!(quorum.quorum_cosignature_age_seconds, 60);
}

#[test]
fn option_b_ml_dsa87_witness_cosignatures_verify_and_refuse_algorithm_confusion() {
    let note_body = C2spCheckpointNote {
        origin: KAT_LOG_NAME.to_owned(),
        tree_size: 9,
        log_root: [0x99u8; 32],
        map_root: Some([0x88u8; 32]),
    }
    .to_note_body()
    .unwrap();
    let now = KAT_TS + 500;
    let (pq_public, pq_secret) = ml_dsa_pair(0x77);
    let pq_pinned = [PinnedWitnessKey {
        witness_id: "org-witness.tearleads.com/v1".to_owned(),
        algorithm: WitnessCosignatureAlgorithm::TearleadsMlDsa87,
        public_key: pq_public,
    }];
    let pq_cosig = sign_witness_cosignature_ml_dsa87(
        "org-witness.tearleads.com/v1",
        &pq_secret,
        &[],
        true,
        &note_body,
        now - 30,
    )
    .unwrap();
    let pq_quorum = verify_witness_quorum(&note_body, &[pq_cosig], &pq_pinned, 1, now).unwrap();
    assert_eq!(pq_quorum.quorum_cosignature_age_seconds, 30);

    let wrong_alg = sign_witness_cosignature_ed25519(
        "org-witness.tearleads.com/v1",
        &[0x22; 32],
        &note_body,
        now,
    )
    .unwrap();
    assert_refused(
        verify_witness_quorum(&note_body, &[wrong_alg], &pq_pinned, 1, now),
        KeyingVerificationCode::MissingDependency,
    );
}

#[test]
fn unwitnessed_queue_coalesces_conservatively_at_cap_64_and_prevents_quiet_log_masking() {
    let mut queue = UnwitnessedCheckpointQueue::new();
    let t0 = KAT_TS;

    for i in 1..=150_u64 {
        queue.record(100 + i, 100, t0 + i * 10);
        assert!(queue.entries().len() <= MAX_UNWITNESSED_QUEUE_LEN);
    }
    assert_eq!(queue.entries().len(), MAX_UNWITNESSED_QUEUE_LEN);
    assert!(
        queue
            .entries()
            .windows(2)
            .all(|pair| pair[0].tree_size < pair[1].tree_size)
    );
    // Smallest-gap conservative `(s_b, t_a)` coalescing merges earliest uniform
    // buckets (101..=104) into `(104, t0 + 10)` while keeping the oldest timestamp.
    assert_eq!(
        queue.entries()[0],
        UnwitnessedCheckpointEntry {
            tree_size: 104,
            first_seen_unix_seconds: t0 + 10,
        }
    );
    assert_eq!(queue.entries().last().unwrap().tree_size, 250);
    let check_now = t0 + 10 + MAX_CHECKPOINT_AGE_SECONDS + 1;
    assert_eq!(
        queue.oldest_age_seconds(check_now),
        Some(MAX_CHECKPOINT_AGE_SECONDS + 1)
    );

    // Pruning below 104 keeps the merged earliest bucket; pruning at 104 drops it.
    let mut partial = queue.clone();
    partial.prune_witnessed(103);
    assert_eq!(partial.entries()[0].tree_size, 104);
    partial.prune_witnessed(104);
    assert!(partial.entries()[0].tree_size > 104);
    assert_eq!(partial.entries()[0].first_seen_unix_seconds, t0 + 50);

    // Quiet-log re-cosigning (`quorum_age = 0`) cannot mask an unwitnessed tail past 24h.
    let status = evaluate_transparency_freshness(0, &queue, check_now);
    assert!(!status.allows_online_reads());
    assert!(matches!(
        status,
        TransparencyFreshnessStatus::Expired { .. }
    ));

    // Re-seeing an existing size at a later time never resets its first_seen timestamp.
    let target_size = queue.entries()[0].tree_size;
    let orig_ts = queue.entries()[0].first_seen_unix_seconds;
    queue.record(target_size, 100, check_now);
    assert_eq!(queue.entries()[0].first_seen_unix_seconds, orig_ts);

    queue.prune_witnessed(250);
    assert_eq!(queue.entries(), []);
    assert!(evaluate_transparency_freshness(60, &queue, check_now).allows_online_reads());
}

#[test]
fn trust_manifest_routes_global_and_org_shard_leaves_and_blocks_cross_log_replay() {
    let global_log = prod_log_fixture().log;
    let (shard_pk, _) = ml_dsa_pair(0x52);
    let shard_wit_pk = ed25519_public_key_from_seed(&[0x53u8; 32]);
    let shard_log = TrustedTransparencyLog {
        log_id: "transparency.tearleads.com/v1/prod/shards/org-sharded-abc".to_owned(),
        log_ml_dsa87_public_key: shard_pk,
        c2sp_ed25519_public_key: None,
        genesis_anchor: GenesisSnapshotAnchor {
            tree_size: 12,
            log_root: hex64('9'),
            source_checkpoint: Some(SourceCheckpointAnchor {
                log_id: KAT_LOG_NAME.to_owned(),
                tree_size: 500,
                log_root: hex64('8'),
                break_glass_dr: false,
            }),
        },
        witnesses: vec![PinnedWitnessKey {
            witness_id: "shard-w1.tearleads.com/v1".to_owned(),
            algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
            public_key: shard_wit_pk.to_vec(),
        }],
        required_witnesses: 1,
        max_colluding_faults: 0,
    };

    let mut org_shards = BTreeMap::new();
    org_shards.insert("org-sharded".to_owned(), shard_log.clone());
    let manifest = TransparencyTrustManifest {
        version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
        tier: TransparencyDeploymentTier::Production,
        global_log: global_log.clone(),
        org_shards,
    };
    manifest.validate().unwrap();

    assert_refused(
        manifest.resolve_trusted_log("transparency.tearleads.com/v1/prod/unknown"),
        KeyingVerificationCode::ObjectMismatch,
    );

    let pop_leaf = TransparencyLeaf::RootIdentityPop(RootIdentityPopLeaf {
        user_id: "user-1".to_owned(),
        root_signing_key_fingerprint: encode_lower_hex(&sha256_bytes(b"s")),
        root_recovery_key_fingerprint: encode_lower_hex(&sha256_bytes(b"r")),
        identity_bundle_fingerprint: encode_lower_hex(&sha256_bytes(b"b")),
        statement_hash: encode_lower_hex(&sha256_bytes(b"h")),
    });
    assert_eq!(
        manifest
            .verify_leaf_log_binding(&global_log.log_id, &pop_leaf)
            .unwrap()
            .log_id,
        global_log.log_id
    );
    assert_refused(
        manifest.verify_leaf_log_binding(&shard_log.log_id, &pop_leaf),
        KeyingVerificationCode::ObjectMismatch,
    );

    let mut sharded_manifest_leaf = manifest_leaf(
        TransparencyManifestObjectKind::Document,
        "doc-1",
        1,
        None,
        '1',
    );
    if let TransparencyLeaf::AccessManifestHead(head) = &mut sharded_manifest_leaf {
        head.organization_id = "org-sharded".to_owned();
    }
    assert_eq!(
        manifest
            .verify_leaf_log_binding(&shard_log.log_id, &sharded_manifest_leaf)
            .unwrap()
            .log_id,
        shard_log.log_id
    );
    assert_refused(
        manifest.verify_leaf_log_binding(&global_log.log_id, &sharded_manifest_leaf),
        KeyingVerificationCode::ObjectMismatch,
    );

    let unsharded = manifest_leaf(
        TransparencyManifestObjectKind::Document,
        "doc-2",
        1,
        None,
        '2',
    );
    assert_eq!(
        manifest
            .verify_leaf_log_binding(&global_log.log_id, &unsharded)
            .unwrap()
            .log_id,
        global_log.log_id
    );
}

#[test]
fn genesis_anchor_and_manifest_validation_enforce_policy_refusals() {
    let (genesis_public, genesis_secret) = ml_dsa_pair(0x81);
    let wit_seed = [0x82u8; 32];
    let genesis_log = TrustedTransparencyLog {
        log_id: "transparency.tearleads.com/v1/prod/r2".to_owned(),
        log_ml_dsa87_public_key: genesis_public,
        c2sp_ed25519_public_key: None,
        genesis_anchor: GenesisSnapshotAnchor {
            tree_size: 12,
            log_root: hex64('9'),
            source_checkpoint: Some(SourceCheckpointAnchor {
                log_id: KAT_LOG_NAME.to_owned(),
                tree_size: 100,
                log_root: hex64('8'),
                break_glass_dr: false,
            }),
        },
        witnesses: vec![PinnedWitnessKey {
            witness_id: "w-gen.tearleads.com/v1".to_owned(),
            algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
            public_key: ed25519_public_key_from_seed(&wit_seed).to_vec(),
        }],
        required_witnesses: 1,
        max_colluding_faults: 0,
    };
    genesis_log.validate().unwrap();

    let sign_at = |size: u64, root: char| {
        sign_transparency_checkpoint(
            UnsignedTransparencyCheckpoint {
                log_id: genesis_log.log_id.clone(),
                tree_size: size,
                log_root: hex64(root),
                map_root: None,
                issued_at: "2026-12-28T20:00:00.000Z".to_owned(),
                log_key_fingerprint: genesis_log.log_key_fingerprint(),
            },
            &genesis_secret,
            &[],
            true,
            None,
        )
        .unwrap()
    };
    genesis_log
        .verify_signed_checkpoint(&sign_at(12, '9'))
        .unwrap();
    assert_refused(
        genesis_log.verify_signed_checkpoint(&sign_at(11, '1')),
        KeyingVerificationCode::Rollback,
    );
    assert_refused(
        genesis_log.verify_signed_checkpoint(&sign_at(12, 'a')),
        KeyingVerificationCode::Equivocation,
    );
}

#[test]
fn manifest_validation_enforces_quorum_tier_and_uniqueness_refusals() {
    let fixture = prod_log_fixture();
    let mut unsafe_log = fixture.log.clone();
    unsafe_log.witnesses.truncate(3);
    unsafe_log.required_witnesses = 2;
    unsafe_log.max_colluding_faults = 1;
    let valid_cp = sign_transparency_checkpoint(
        UnsignedTransparencyCheckpoint {
            log_id: KAT_LOG_NAME.to_owned(),
            tree_size: 1,
            log_root: hex64('1'),
            map_root: None,
            issued_at: "2026-12-28T20:00:00.000Z".to_owned(),
            log_key_fingerprint: unsafe_log.log_key_fingerprint(),
        },
        &fixture.log_secret,
        &[],
        true,
        None,
    )
    .unwrap();
    assert_refused(
        unsafe_log.verify_witnessed_checkpoint(&valid_cp, KAT_TS),
        KeyingVerificationCode::InvalidShape,
    );

    let base_manifest = TransparencyTrustManifest {
        version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
        tier: TransparencyDeploymentTier::Production,
        global_log: fixture.log.clone(),
        org_shards: BTreeMap::new(),
    };
    let mut rotation_ok = base_manifest.clone();
    rotation_ok.global_log.log_id = "transparency.tearleads.com/v1/prod/r2".to_owned();
    rotation_ok.validate().unwrap();

    let mut dup_id = base_manifest.clone();
    dup_id.global_log.witnesses[1].witness_id = dup_id.global_log.witnesses[0].witness_id.clone();
    let mut bad_ver = base_manifest.clone();
    bad_ver.version = 2;
    let mut prod_f0 = base_manifest.clone();
    prod_f0.global_log.max_colluding_faults = 0;
    let mut wrong_tier = base_manifest.clone();
    wrong_tier.global_log.log_id = "transparency.tearleads.com/v1/staging".to_owned();
    let mut wrong_shard_tier = base_manifest.clone();
    let mut bad_shard = fixture.log.clone();
    bad_shard.log_id = "transparency.tearleads.com/v1/staging/shards/org-x".to_owned();
    wrong_shard_tier
        .org_shards
        .insert("org-x".to_owned(), bad_shard);
    let mut witness_reuses_ed25519 = base_manifest.clone();
    witness_reuses_ed25519.global_log.witnesses[0].public_key =
        fixture.log.c2sp_ed25519_public_key.unwrap().to_vec();
    let mut witness_reuses_ml_dsa = base_manifest.clone();
    witness_reuses_ml_dsa.global_log.witnesses[0] = PinnedWitnessKey {
        witness_id: "w-self.tearleads.com/v1".to_owned(),
        algorithm: WitnessCosignatureAlgorithm::TearleadsMlDsa87,
        public_key: fixture.log.log_ml_dsa87_public_key.clone(),
    };
    let mut reused_shard_id = base_manifest;
    let mut shard_dup = fixture.log;
    shard_dup.log_id = "transparency.tearleads.com/v1/prod/shards/org-shared".to_owned();
    reused_shard_id
        .org_shards
        .insert("org-dup-1".to_owned(), shard_dup.clone());
    reused_shard_id
        .org_shards
        .insert("org-dup-2".to_owned(), shard_dup);

    for (invalid, code) in [
        (dup_id, KeyingVerificationCode::DuplicateEntry),
        (bad_ver, KeyingVerificationCode::InvalidDomain),
        (prod_f0, KeyingVerificationCode::InvalidShape),
        (wrong_tier, KeyingVerificationCode::InvalidShape),
        (wrong_shard_tier, KeyingVerificationCode::InvalidShape),
        (witness_reuses_ed25519, KeyingVerificationCode::Unauthorized),
        (witness_reuses_ml_dsa, KeyingVerificationCode::Unauthorized),
        (reused_shard_id, KeyingVerificationCode::DuplicateEntry),
    ] {
        assert_refused(invalid.validate(), code);
    }
}
