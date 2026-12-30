//! Byzantine-fault-tolerant witnessed timestamp upper-bound tests for
//! `.tlproof` v1 bundles (`M=3, N=4, f=1`).

use tearleads_core::encode_lower_hex;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::provenance::{ProvenanceHistoricalCheckpoint, serialize_provenance_bundle};
use tearleads_core::transparency::{
    GenesisSnapshotAnchor, PinnedWitnessKey, SignedTransparencyCheckpoint,
    TRANSPARENCY_TRUST_MANIFEST_VERSION, TransparencyDeploymentTier, TransparencyLeaf,
    TransparencyTrustManifest, TrustedTransparencyLog, UnsignedTransparencyCheckpoint,
    WitnessCosignatureAlgorithm, ed25519_public_key_from_seed, rfc6962_create_consistency_proof,
    rfc6962_merkle_root, serialize_transparency_trust_manifest, sign_transparency_checkpoint,
    sign_witness_cosignature_ed25519,
};

use super::test_fixture::build_valid_fixture;
use super::verify_provenance_bundle_offline;

const PROD_LOG_ID: &str = "transparency.tearleads.com/v1/prod";

fn sign_multi_witness_checkpoint(
    leaves: &[TransparencyLeaf],
    tree_size: usize,
    log_pub: &[u8],
    log_sec: &[u8],
    signers: &[(&str, &[u8; 32], u64)],
    issued_at: &str,
) -> SignedTransparencyCheckpoint {
    let hashes: Vec<[u8; 32]> = leaves[..tree_size]
        .iter()
        .map(|l| l.leaf_hash().expect("leaf hash"))
        .collect();
    let mut cp = sign_transparency_checkpoint(
        UnsignedTransparencyCheckpoint {
            log_id: PROD_LOG_ID.to_owned(),
            tree_size: tree_size as u64,
            log_root: encode_lower_hex(&rfc6962_merkle_root(&hashes)),
            map_root: None,
            issued_at: issued_at.to_owned(),
            log_key_fingerprint: encode_lower_hex(&sha256_bytes(log_pub)),
        },
        log_sec,
        &[],
        true,
        None,
    )
    .expect("sign checkpoint");
    let note = cp.unsigned.to_c2sp_note_body().expect("note");
    for (wit_id, seed, ts) in signers {
        cp.witness_cosignatures.push(
            sign_witness_cosignature_ed25519(*wit_id, seed, &note, *ts).expect("sign witness"),
        );
    }
    cp
}

fn make_3_of_4_manifest(
    log_pub: &[u8],
    witnesses: &[(&str, &[u8; 32])],
) -> TransparencyTrustManifest {
    TransparencyTrustManifest {
        version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
        tier: TransparencyDeploymentTier::Production,
        global_log: TrustedTransparencyLog {
            log_id: PROD_LOG_ID.to_owned(),
            log_ml_dsa87_public_key: log_pub.to_vec(),
            c2sp_ed25519_public_key: None,
            genesis_anchor: GenesisSnapshotAnchor::greenfield(),
            witnesses: witnesses
                .iter()
                .map(|(id, seed)| PinnedWitnessKey {
                    witness_id: (*id).to_owned(),
                    algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
                    public_key: ed25519_public_key_from_seed(seed).to_vec(),
                })
                .collect(),
            required_witnesses: 3,
            max_colluding_faults: 1,
        },
        org_shards: std::collections::BTreeMap::new(),
    }
}

#[test]
fn tlproof_upper_bound_ignores_single_backdating_witness_under_3_of_4_f1() {
    let f = build_valid_fixture(false, false);
    let log_pub = &f.manifest.global_log.log_ml_dsa87_public_key;
    let seeds = [[0x91_u8; 32], [0x92_u8; 32], [0x93_u8; 32], [0x94_u8; 32]];
    let manifest = make_3_of_4_manifest(
        log_pub,
        &[
            ("w1.tearleads.test", &seeds[0]),
            ("w2.tearleads.test", &seeds[1]),
            ("w3.tearleads.test", &seeds[2]),
            ("w4.tearleads.test", &seeds[3]),
        ],
    );
    let manifest_json = serialize_transparency_trust_manifest(&manifest).expect("manifest json");
    let (backdated_hist_ts, honest_hist_ts, backdated_main_ts, honest_main_ts) = (
        1_700_000_000_u64,
        1_780_272_120_u64,
        1_700_000_500_u64,
        1_780_272_180_u64,
    );
    let (full_size, hist_size) = (f.leaves.len(), f.leaves.len() - 1);
    let hist_cp = sign_multi_witness_checkpoint(
        &f.leaves,
        hist_size,
        log_pub,
        &f.log_sk,
        &[
            ("w1.tearleads.test", &seeds[0], backdated_hist_ts),
            ("w2.tearleads.test", &seeds[1], honest_hist_ts),
            ("w3.tearleads.test", &seeds[2], honest_hist_ts + 10),
        ],
        "2026-06-01T00:02:00.000Z",
    );
    let main_cp = sign_multi_witness_checkpoint(
        &f.leaves,
        full_size,
        log_pub,
        &f.log_sk,
        &[
            ("w1.tearleads.test", &seeds[0], backdated_main_ts),
            ("w2.tearleads.test", &seeds[1], honest_main_ts),
            ("w4.tearleads.test", &seeds[3], honest_main_ts + 10),
        ],
        "2026-06-01T00:03:00.000Z",
    );
    let all_hashes: Vec<[u8; 32]> = f
        .leaves
        .iter()
        .map(|l| l.leaf_hash().expect("leaf hash"))
        .collect();
    let consistency: Vec<String> = rfc6962_create_consistency_proof(&all_hashes, hist_size as u64)
        .expect("consistency")
        .iter()
        .map(|h| encode_lower_hex(h))
        .collect();

    let mut b = f.bundle.clone();
    b.trust_manifest = Some(manifest);
    b.transparency_proof.logs[0].log_id = PROD_LOG_ID.to_owned();
    b.transparency_proof.logs[0].current_checkpoint = main_cp.clone();
    b.transparency_proof.logs[0].witnessed_checkpoint = main_cp;
    b.historical_checkpoints = vec![ProvenanceHistoricalCheckpoint {
        log_id: PROD_LOG_ID.to_owned(),
        checkpoint: hist_cp,
        consistency_proof: consistency,
    }];
    let bundle_json = serialize_provenance_bundle(&b).expect("serialize");

    let report = verify_provenance_bundle_offline(&bundle_json, Some(&manifest_json), None, true)
        .expect("valid 3-of-4 f=1 bundle must verify");

    assert_eq!(
        report.logs[0].quorum_timestamp_unix_seconds,
        backdated_main_ts
    );
    assert_eq!(
        report.logs[0].witnessed_upper_bound_unix_seconds,
        honest_main_ts
    );
    assert_eq!(
        report.historical_checkpoints[0].quorum_timestamp_unix_seconds,
        backdated_hist_ts
    );
    assert_eq!(
        report.historical_checkpoints[0].witnessed_upper_bound_unix_seconds,
        honest_hist_ts
    );
    assert_eq!(
        report.updates[0].witnessed_upper_bound_unix_seconds, honest_hist_ts,
        "single backdating witness must not forge historical checkpoint upper bound"
    );
    assert_eq!(
        report.updates[1].witnessed_upper_bound_unix_seconds, honest_main_ts,
        "single backdating witness must not forge main checkpoint upper bound"
    );

    assert_4_of_4_upper_bound(
        &f,
        &mut b,
        &manifest_json,
        &seeds,
        backdated_main_ts,
        honest_main_ts,
    );
}

fn assert_4_of_4_upper_bound(
    f: &super::test_fixture::TestFixture,
    b: &mut tearleads_core::provenance::ProvenanceBundle,
    manifest_json: &str,
    seeds: &[[u8; 32]; 4],
    backdated_main_ts: u64,
    honest_main_ts: u64,
) {
    let main_cp_4 = sign_multi_witness_checkpoint(
        &f.leaves,
        f.leaves.len(),
        &f.manifest.global_log.log_ml_dsa87_public_key,
        &f.log_sk,
        &[
            ("w1.tearleads.test", &seeds[0], backdated_main_ts),
            ("w2.tearleads.test", &seeds[1], honest_main_ts),
            ("w3.tearleads.test", &seeds[2], honest_main_ts + 5),
            ("w4.tearleads.test", &seeds[3], honest_main_ts + 10),
        ],
        "2026-06-01T00:03:00.000Z",
    );
    b.transparency_proof.logs[0].current_checkpoint = main_cp_4.clone();
    b.transparency_proof.logs[0].witnessed_checkpoint = main_cp_4;
    let bundle_4_json = serialize_provenance_bundle(b).expect("serialize 4-of-4");
    let report_4 =
        verify_provenance_bundle_offline(&bundle_4_json, Some(manifest_json), None, true)
            .expect("valid 4-of-4 f=1 bundle must verify");
    assert_eq!(
        report_4.logs[0].quorum_timestamp_unix_seconds,
        honest_main_ts
    );
    assert_eq!(
        report_4.logs[0].witnessed_upper_bound_unix_seconds,
        honest_main_ts
    );
    assert_eq!(
        report_4.updates[1].witnessed_upper_bound_unix_seconds,
        honest_main_ts
    );
}

#[test]
fn provenance_bundle_debug_redacts_content_keys_and_plaintext_updates() {
    let f = build_valid_fixture(false, false);
    let dek_b64 = f.bundle.content_keys.get(&1).expect("epoch 1 dek");
    let update_b64 = &f.bundle.updates[0].plaintext_base64;
    let bundle_dbg = format!("{:?}", f.bundle);
    let update_dbg = format!("{:?}", f.bundle.updates[0]);
    assert!(bundle_dbg.contains("<redacted 1 epoch key(s)>"));
    assert!(!bundle_dbg.contains(dek_b64.as_str()));
    assert!(update_dbg.contains("<redacted "));
    assert!(!update_dbg.contains(update_b64.as_str()));
}

#[test]
fn tlproof_refuses_strict_freshness_without_now_unix_seconds() {
    let f = build_valid_fixture(false, false);
    let err = verify_provenance_bundle_offline(&f.bundle_json, Some(&f.manifest_json), None, false)
        .expect_err("strict freshness verification without nowUnixSeconds must fail closed");
    assert!(
        err.to_string()
            .contains("nowUnixSeconds is required when allowExpiredFreshness is false"),
        "unexpected error: {err}"
    );
}
