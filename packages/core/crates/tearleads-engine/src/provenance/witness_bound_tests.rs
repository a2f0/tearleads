//! Byzantine-fault-tolerant witnessed timestamp upper-bound tests for
//! `.tlproof` v1 bundles (`M=3, N=4, f=1`).

use std::collections::BTreeMap;

use tearleads_core::encode_lower_hex;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::provenance::{ProvenanceHistoricalCheckpoint, serialize_provenance_bundle};
use tearleads_core::transparency::{
    GenesisSnapshotAnchor, PinnedWitnessKey, SignedTransparencyCheckpoint,
    TRANSPARENCY_TRUST_MANIFEST_VERSION, TransparencyDeploymentTier,
    TransparencyInclusionProofEntry, TransparencyLeaf, TransparencyTrustManifest,
    TrustedTransparencyLog, UnsignedTransparencyCheckpoint, WitnessCosignatureAlgorithm,
    ed25519_public_key_from_seed, rfc6962_create_consistency_proof, rfc6962_create_inclusion_proof,
    rfc6962_merkle_root, serialize_transparency_trust_manifest, sign_transparency_checkpoint,
    sign_witness_cosignature_ed25519,
};

use super::test_fixture::{LOG_ID, WITNESS_ID, build_valid_fixture};
use super::verify_provenance_bundle_offline;

const PROD_LOG_ID: &str = "transparency.tearleads.com/v1/prod";

pub(super) fn sign_multi_witness_checkpoint(
    log_id: &str,
    leaves: &[TransparencyLeaf],
    tree_size: usize,
    (log_pub, log_sec): (&[u8], &[u8]),
    signers: &[(&str, &[u8; 32], u64)],
    issued_at: &str,
) -> SignedTransparencyCheckpoint {
    let leaf_hashes: Vec<[u8; 32]> = leaves[..tree_size]
        .iter()
        .map(|l| l.leaf_hash().expect("leaf hash"))
        .collect();
    let root = rfc6962_merkle_root(&leaf_hashes);
    let unsigned = UnsignedTransparencyCheckpoint {
        log_id: log_id.to_owned(),
        tree_size: tree_size as u64,
        log_root: encode_lower_hex(&root),
        map_root: None,
        issued_at: issued_at.to_owned(),
        log_key_fingerprint: encode_lower_hex(&sha256_bytes(log_pub)),
    };
    let mut cp =
        sign_transparency_checkpoint(unsigned, log_sec, &[], true, None).expect("sign checkpoint");
    let note_body = cp.unsigned.to_c2sp_note_body().expect("note body");
    for (wit_id, seed, ts) in signers {
        cp.witness_cosignatures.push(
            sign_witness_cosignature_ed25519(*wit_id, seed, &note_body, *ts).expect("cosign"),
        );
    }
    cp
}

pub(super) fn build_inclusion_entries(
    all_hashes: &[[u8; 32]],
) -> Vec<TransparencyInclusionProofEntry> {
    all_hashes
        .iter()
        .enumerate()
        .map(|(idx, lh)| {
            let path = rfc6962_create_inclusion_proof(all_hashes, idx as u64).expect("inc");
            TransparencyInclusionProofEntry {
                leaf_hash: encode_lower_hex(lh),
                leaf_index: idx as u64,
                audit_path: path.iter().map(|h| encode_lower_hex(h)).collect(),
                canonical_leaf_json: None,
            }
        })
        .collect()
}

fn build_trust_manifest(
    tier: TransparencyDeploymentTier,
    log_id: &str,
    log_pub: Vec<u8>,
    witnesses: Vec<PinnedWitnessKey>,
    required_witnesses: usize,
    max_colluding_faults: usize,
) -> TransparencyTrustManifest {
    TransparencyTrustManifest {
        version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
        tier,
        global_log: TrustedTransparencyLog {
            log_id: log_id.to_owned(),
            log_ml_dsa87_public_key: log_pub,
            c2sp_ed25519_public_key: None,
            genesis_anchor: GenesisSnapshotAnchor::greenfield(),
            witnesses,
            required_witnesses,
            max_colluding_faults,
        },
        org_shards: BTreeMap::new(),
    }
}

pub(super) fn build_local_trust_manifest(
    log_pub: Vec<u8>,
    witness_pub: &[u8; 32],
) -> (TransparencyTrustManifest, String) {
    let manifest = build_trust_manifest(
        TransparencyDeploymentTier::Local,
        LOG_ID,
        log_pub,
        vec![PinnedWitnessKey {
            witness_id: WITNESS_ID.to_owned(),
            algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
            public_key: witness_pub.to_vec(),
        }],
        1,
        0,
    );
    let manifest_json = serialize_transparency_trust_manifest(&manifest).expect("manifest json");
    (manifest, manifest_json)
}

fn make_3_of_4_manifest(log_pub: &[u8], seeds: &[[u8; 32]; 4]) -> TransparencyTrustManifest {
    let pinned = (1..)
        .zip(seeds)
        .map(|(n, seed)| PinnedWitnessKey {
            witness_id: format!("w{n}.tearleads.test"),
            algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
            public_key: ed25519_public_key_from_seed(seed).to_vec(),
        })
        .collect();
    build_trust_manifest(
        TransparencyDeploymentTier::Production,
        PROD_LOG_ID,
        log_pub.to_vec(),
        pinned,
        3,
        1,
    )
}

#[test]
fn tlproof_upper_bound_ignores_single_backdating_witness_under_3_of_4_f1() {
    let f = build_valid_fixture(false, false);
    let log_pub = &f.manifest.global_log.log_ml_dsa87_public_key;
    let seeds = [[0x91_u8; 32], [0x92_u8; 32], [0x93_u8; 32], [0x94_u8; 32]];
    let manifest = make_3_of_4_manifest(log_pub, &seeds);
    let manifest_json = serialize_transparency_trust_manifest(&manifest).expect("manifest json");
    let (backdated_hist_ts, honest_hist_ts, backdated_main_ts, honest_main_ts) = (
        1_700_000_000_u64,
        1_780_272_120_u64,
        1_700_000_500_u64,
        1_780_272_180_u64,
    );
    let (full_size, hist_size) = (f.leaves.len(), f.leaves.len() - 1);
    let sign_cp = |size, signers: &[(&str, &[u8; 32], u64)], issued_at| {
        sign_multi_witness_checkpoint(
            PROD_LOG_ID,
            &f.leaves,
            size,
            (log_pub, &f.log_sk),
            signers,
            issued_at,
        )
    };
    let hist_cp = sign_cp(
        hist_size,
        &[
            ("w1.tearleads.test", &seeds[0], backdated_hist_ts),
            ("w2.tearleads.test", &seeds[1], honest_hist_ts),
            ("w3.tearleads.test", &seeds[2], honest_hist_ts + 10),
        ],
        "2026-06-01T00:02:00.000Z",
    );
    let main_cp = sign_cp(
        full_size,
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
        PROD_LOG_ID,
        &f.leaves,
        f.leaves.len(),
        (&f.manifest.global_log.log_ml_dsa87_public_key, &f.log_sk),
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
