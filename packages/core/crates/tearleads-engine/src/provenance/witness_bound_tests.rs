//! Byzantine-fault-tolerant witnessed timestamp upper-bound tests for
//! `.tlproof` v1 bundles (`M=3, N=4, f=1`).

use tearleads_core::provenance::{ProvenanceHistoricalCheckpoint, serialize_provenance_bundle};
use tearleads_core::transparency::test_log::{TestLog, cosign, pinned_witness};
use tearleads_core::transparency::{
    SignedTransparencyCheckpoint, TransparencyDeploymentTier, serialize_transparency_trust_manifest,
};

use super::test_fixture::{TestFixture, build_valid_fixture};
use super::verify_provenance_bundle_offline;

const PROD_LOG_ID: &str = "transparency.tearleads.com/v1/prod";

const WITNESSES: [(&str, u8); 4] = [
    ("w1.tearleads.test", 0x91),
    ("w2.tearleads.test", 0x92),
    ("w3.tearleads.test", 0x93),
    ("w4.tearleads.test", 0x94),
];

/// The log of `f` in production. Three of its four witnesses have to cosign, and one may lie.
fn log_with_four_witnesses(f: &TestFixture) -> TestLog {
    let mut log = f.log.clone();
    PROD_LOG_ID.clone_into(&mut log.trusted.log_id);
    log.trusted.witnesses = WITNESSES
        .map(|(name, seed)| pinned_witness(name, seed))
        .to_vec();
    log.trusted.required_witnesses = 3;
    log.trusted.max_colluding_faults = 1;
    log
}

/// The checkpoint of the first `size` leaves. Each of `signers` is the index of a witness,
/// and when it cosigns.
fn cosigned(log: &TestLog, size: usize, signers: &[(usize, u64)]) -> SignedTransparencyCheckpoint {
    let mut checkpoint = log.checkpoint(size, None, None);
    for &(index, at) in signers {
        let (name, seed) = WITNESSES[index];
        cosign(&mut checkpoint, name, seed, at);
    }
    checkpoint
}

#[test]
fn tlproof_upper_bound_ignores_single_backdating_witness_under_3_of_4_f1() {
    let f = build_valid_fixture(false, false);
    let log = log_with_four_witnesses(&f);
    let manifest = log.manifest(TransparencyDeploymentTier::Production, &[]);
    let manifest_json = serialize_transparency_trust_manifest(&manifest).expect("manifest json");
    let (backdated_hist_ts, honest_hist_ts, backdated_main_ts, honest_main_ts) = (
        1_700_000_000_u64,
        1_780_272_120_u64,
        1_700_000_500_u64,
        1_780_272_180_u64,
    );
    let (full_size, hist_size) = (log.size(), log.size() - 1);
    let hist_cp = cosigned(
        &log.at("2026-06-01T00:02:00.000Z"),
        hist_size,
        &[
            (0, backdated_hist_ts),
            (1, honest_hist_ts),
            (2, honest_hist_ts + 10),
        ],
    );
    let main_cp = cosigned(
        &log,
        full_size,
        &[
            (0, backdated_main_ts),
            (1, honest_main_ts),
            (3, honest_main_ts + 10),
        ],
    );

    let mut b = f.bundle.clone();
    b.trust_manifest = Some(manifest);
    b.transparency_proof.logs[0].log_id = PROD_LOG_ID.to_owned();
    b.transparency_proof.logs[0].current_checkpoint = main_cp.clone();
    b.transparency_proof.logs[0].witnessed_checkpoint = main_cp;
    b.historical_checkpoints = vec![ProvenanceHistoricalCheckpoint {
        log_id: PROD_LOG_ID.to_owned(),
        checkpoint: hist_cp,
        consistency_proof: log.consistency(hist_size, full_size),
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
        &log,
        &mut b,
        &manifest_json,
        backdated_main_ts,
        honest_main_ts,
    );
}

fn assert_4_of_4_upper_bound(
    log: &TestLog,
    b: &mut tearleads_core::provenance::ProvenanceBundle,
    manifest_json: &str,
    backdated_main_ts: u64,
    honest_main_ts: u64,
) {
    let main_cp_4 = cosigned(
        log,
        log.size(),
        &[
            (0, backdated_main_ts),
            (1, honest_main_ts),
            (2, honest_main_ts + 5),
            (3, honest_main_ts + 10),
        ],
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
