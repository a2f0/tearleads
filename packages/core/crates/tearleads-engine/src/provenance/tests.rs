//! End-to-end cryptographic, Loro replay, `PeerClaim`, strict-witnessed
//! transparency, and negative tamper test suite for `.tlproof` v1 bundles.

use tearleads_core::encode_lower_hex;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::provenance::{parse_provenance_bundle, serialize_provenance_bundle};
use tearleads_core::transparency::rfc6962_create_consistency_proof;

use super::export_bundle::encode_log_id_segment;
use super::report::verify_provenance_report_to_json;
use super::test_fixture::{DOC_ID, LOG_ID, U1_ID, build_valid_fixture, sign_witnessed_checkpoint};
use super::verify::verify_provenance_bundle_offline;

#[test]
fn valid_tlproof_bundle_verifies_offline_with_authored_relayed_and_historical_bounds() {
    let f = build_valid_fixture(false, false);
    let parsed = parse_provenance_bundle(&f.bundle_json).expect("roundtrip parse");
    assert_eq!(parsed.document_id, DOC_ID);

    let report = verify_provenance_bundle_offline(
        &f.bundle_json,
        Some(&f.manifest_json),
        Some(f.witnessed_ts_final + 10),
        false,
    )
    .expect("valid .tlproof must verify");
    assert!(!report.used_embedded_trust_manifest);
    assert_eq!(report.updates.len(), 2);
    assert_eq!(
        report.updates[0].witnessed_upper_bound_unix_seconds,
        f.witnessed_ts_early
    );
    assert_eq!(
        report.updates[1].witnessed_upper_bound_unix_seconds,
        f.witnessed_ts_final
    );
    assert_eq!(report.updates[1].causal_dependency_update_ids, vec![U1_ID]);
    assert_eq!(report.spans.len(), 2);
    assert_eq!(report.spans[0].authority_kind.as_str(), "authored");
    assert_eq!(report.spans[1].authority_kind.as_str(), "relayed");
    assert_eq!(report.spans[0].transparency.log_id.as_deref(), Some(LOG_ID));

    let json_report = verify_provenance_report_to_json(&report);
    assert_eq!(json_report["documentId"].as_str(), Some(DOC_ID));
    assert_eq!(json_report["updates"].as_array().map(Vec::len), Some(2));

    // Archival verification past 24h succeeds when allow_expired_freshness is true,
    // and fails closed under strict export policy (allow_expired_freshness: false).
    let archival_now = f.witnessed_ts_final + 48 * 3600;
    let archival = verify_provenance_bundle_offline(
        &f.bundle_json,
        Some(&f.manifest_json),
        Some(archival_now),
        true,
    )
    .expect("archival offline bundle past 24h must still verify");
    assert_eq!(archival.updates.len(), 2);
    assert!(
        verify_provenance_bundle_offline(
            &f.bundle_json,
            Some(&f.manifest_json),
            Some(archival_now),
            false,
        )
        .is_err()
    );
}

#[test]
fn tlproof_rejects_altered_loro_bytes_and_altered_write_header() {
    let f = build_valid_fixture(false, false);

    // 1. Altered Loro plaintext bytes
    let mut altered_loro = f.bundle.clone();
    let mut pt = decode_canonical_base64(&altered_loro.updates[0].plaintext_base64).expect("pt");
    pt[0] ^= 0x01;
    altered_loro.updates[0].plaintext_base64 = encode_canonical_base64(&pt);
    let json = serialize_provenance_bundle(&altered_loro).expect("ser");
    assert!(
        verify_provenance_bundle_offline(&json, Some(&f.manifest_json), None, true).is_err(),
        "altered Loro bytes must be refused"
    );

    // 2. Altered WriteHeader field
    let mut altered_wh = f.bundle.clone();
    let mut wh: serde_json::Value =
        serde_json::from_str(&altered_wh.updates[0].write_header_json).expect("wh");
    wh["signedAt"] = serde_json::Value::String("2026-06-01T00:09:59.000Z".to_owned());
    altered_wh.updates[0].write_header_json =
        crate::sync::artifact_from_json(&wh).expect("wh canon").json;
    let json2 = serialize_provenance_bundle(&altered_wh).expect("ser2");
    assert!(
        verify_provenance_bundle_offline(&json2, Some(&f.manifest_json), None, true).is_err(),
        "altered WriteHeader must be refused"
    );
}

#[test]
fn tlproof_rejects_forged_peer_claim_and_revoked_device() {
    // Forged PeerClaim signature embedded in Loro metadata must fail closed.
    let forged = build_valid_fixture(false, true);
    assert!(
        verify_provenance_bundle_offline(
            &forged.bundle_json,
            Some(&forged.manifest_json),
            None,
            true,
        )
        .is_err(),
        "forged PeerClaim must be refused"
    );

    // Device B revoked in UserDeviceState v3 signing update 2 citing v3 stateHash must fail closed.
    let revoked = build_valid_fixture(true, false);
    assert!(
        verify_provenance_bundle_offline(
            &revoked.bundle_json,
            Some(&revoked.manifest_json),
            None,
            true,
        )
        .is_err(),
        "revoked device citing post-revocation stateHash must be refused"
    );
}

#[test]
fn tlproof_rejects_unwitnessed_leaf_tampered_witness_and_stripped_inclusion() {
    let f = build_valid_fixture(false, false);

    // 1. Unwitnessed leaf (witnessedCheckpoint stops before last leaf, even though currentCheckpoint includes it)
    let mut unwit = f.bundle.clone();
    let cp_prev = sign_witnessed_checkpoint(
        &f.leaves,
        f.leaves.len() - 1,
        &f.manifest.global_log.log_ml_dsa87_public_key,
        &f.log_sk,
        &f.witness_seed,
        f.witnessed_ts_early,
        "2026-06-01T00:01:00.000Z",
    );
    let all_hashes: Vec<[u8; 32]> = f
        .leaves
        .iter()
        .map(|l| l.leaf_hash().expect("lh"))
        .collect();
    let cons = rfc6962_create_consistency_proof(&all_hashes, (f.leaves.len() - 1) as u64)
        .expect("cons")
        .iter()
        .map(|h| encode_lower_hex(h))
        .collect();
    unwit.historical_checkpoints.clear();
    unwit.transparency_proof.logs[0].witnessed_checkpoint = cp_prev;
    unwit.transparency_proof.logs[0].witness_consistency_proof = cons;
    let unwit_json = serialize_provenance_bundle(&unwit).expect("unwit ser");
    assert!(
        verify_provenance_bundle_offline(&unwit_json, Some(&f.manifest_json), None, true).is_err(),
        "unwitnessed leaf outside witnessedCheckpoint must be refused by strict_witnessed"
    );

    // 2. Tampered witness cosignature
    let mut bad_wit = f.bundle.clone();
    let mut sig = decode_canonical_base64(
        &bad_wit.transparency_proof.logs[0]
            .witnessed_checkpoint
            .witness_cosignatures[0]
            .signature,
    )
    .expect("cosig");
    sig[0] ^= 0x80;
    bad_wit.transparency_proof.logs[0]
        .witnessed_checkpoint
        .witness_cosignatures[0]
        .signature = encode_canonical_base64(&sig);
    let bad_wit_json = serialize_provenance_bundle(&bad_wit).expect("bad wit ser");
    assert!(
        verify_provenance_bundle_offline(&bad_wit_json, Some(&f.manifest_json), None, true)
            .is_err(),
        "tampered witness cosignature must be refused"
    );

    // 3. Stripped inclusion proof
    let mut stripped = f.bundle.clone();
    stripped.transparency_proof.logs[0].inclusions.pop();
    let stripped_json = serialize_provenance_bundle(&stripped).expect("stripped ser");
    assert!(
        verify_provenance_bundle_offline(&stripped_json, Some(&f.manifest_json), None, true)
            .is_err(),
        "stripped inclusion proof must be refused"
    );
}

#[test]
fn tlproof_rejects_tampered_committed_version_vector_hash_and_url_encodes_log_id() {
    let f = build_valid_fixture(false, false);
    assert_eq!(
        encode_log_id_segment(LOG_ID),
        "transparency.tearleads.com%2Fv1%2Flocal"
    );

    let mut bad_cvv = f.bundle.clone();
    bad_cvv.updates[0]
        .content_head
        .committed_version_vector_hash = encode_lower_hex(&[0xab; 32]);
    let bad_cvv_json = serialize_provenance_bundle(&bad_cvv).expect("bad cvv ser");
    assert!(
        verify_provenance_bundle_offline(&bad_cvv_json, Some(&f.manifest_json), None, true)
            .is_err(),
        "tampered committedVersionVectorHash must be refused"
    );
}

#[test]
fn export_refuses_missing_content_head_and_missing_witnessed_checkpoint() {
    use std::collections::{BTreeMap, BTreeSet, VecDeque};

    use tearleads_core::provenance::ProvenanceUpdateEntry;

    use super::export_bundle::CollectedProjectionArtifacts;
    use super::export_http::{ExportWork, decrypt_export_updates, ingest_checkpoint_response};
    use crate::blobs::PureRustBulkCrypto;

    let raw_without_content_head = vec![serde_json::json!({
        "id": U1_ID,
        "createdAt": "2026-06-01T00:01:00.000Z",
        "partialStartVersionVector": "",
        "partialEndVersionVector": "",
        "dependencyVersionVector": "",
        "plaintextHash": encode_lower_hex(&[0x11; 32]),
        "encryptedData": "AAAA",
        "writeHeader": { "contentKeyEpoch": 1 },
    })];
    let deks = BTreeMap::new();
    let err = decrypt_export_updates(
        &PureRustBulkCrypto,
        DOC_ID,
        super::test_fixture::ORG_ID,
        &deks,
        &raw_without_content_head,
    )
    .expect_err("export must refuse update missing contentHead");
    assert!(
        err.to_string().contains("document_content_head"),
        "unexpected error: {err}"
    );

    let mut work = ExportWork {
        doc_projection: serde_json::Value::Null,
        proj: CollectedProjectionArtifacts {
            organization_id: super::test_fixture::ORG_ID.to_owned(),
            container_manifests: Vec::new(),
            document_manifests: Vec::new(),
            content_key_bundles_by_epoch: BTreeMap::new(),
            principal_policies: Vec::new(),
            cited_user_ids: BTreeSet::new(),
        },
        expected_ls: String::new(),
        expected_th: String::new(),
        current_epoch: 1,
        current_commitment: String::new(),
        deks: BTreeMap::new(),
        raw_updates: Vec::new(),
        seen_cursors: BTreeSet::new(),
        pending_users: VecDeque::new(),
        active_user: None,
        identities: Vec::new(),
        updates: Vec::<ProvenanceUpdateEntry>::new(),
        pending_checkpoint_logs: VecDeque::new(),
        active_checkpoint_log: Some(LOG_ID.to_owned()),
        witnessed_by_log: BTreeMap::new(),
        pending_inclusions: VecDeque::new(),
        active_inclusion: None,
        inclusions_by_log: BTreeMap::new(),
    };
    let resp_no_witness = serde_json::json!({
        "signedCheckpoint": { "treeSize": 1 },
        "witnessedCheckpoint": serde_json::Value::Null,
    });
    let err2 = ingest_checkpoint_response(&mut work, &resp_no_witness)
        .expect_err("export must refuse null witnessedCheckpoint");
    assert!(
        err2.to_string().contains("witnessedCheckpoint"),
        "unexpected error: {err2}"
    );
}
