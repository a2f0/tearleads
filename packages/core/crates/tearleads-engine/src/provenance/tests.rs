//! End-to-end cryptographic, Loro replay, `PeerClaim`, strict-witnessed
//! transparency, and negative tamper test suite for `.tlproof` v1 bundles.

use tearleads_core::canonical::KeyingHashDomain;
use tearleads_core::encode_lower_hex;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::provenance::{
    ProvenanceBundle, parse_provenance_bundle, serialize_provenance_bundle,
};
use tearleads_core::transparency::{
    TransparencyInclusionProofEntry, TransparencyLeaf, TransparencyManifestObjectKind,
    encode_transparency_proof_envelope_json, parse_transparency_proof_envelope,
    rfc6962_create_consistency_proof,
};

use super::export_bundle::{collect_peer_claim_authors_from_updates, encode_log_id_segment};
use super::export_test_fixture::make_empty_export_work;
use super::report::verify_provenance_report_to_json;
use super::test_fixture::{
    DOC_ID, DocManifestChainMode, FixtureOptions, ORG_ID, RevokeDevBMode, TestFixture, U1_ID,
    build_valid_fixture, build_valid_fixture_with_options, hash_canonical_domain,
    sign_canonical_domain,
};
use super::test_fixture_updates::access_manifest_head_leaf;
use super::transparency_test_fixture::{
    LOG_ID, build_inclusion_entries, sign_witnessed_checkpoint,
};
use super::verify::verify_provenance_bundle_offline;

fn assert_offline_err(
    bundle_json: &str,
    manifest_json: &str,
    expected_substrings: &[&str],
    ctx: &str,
) {
    let err = verify_provenance_bundle_offline(bundle_json, Some(manifest_json), None, true)
        .expect_err(ctx);
    let msg = err.to_string();
    assert!(
        expected_substrings.iter().any(|s| msg.contains(s)),
        "{ctx}: unexpected error: {msg}"
    );
}

fn assert_mutated_bundle_err(
    f: &TestFixture,
    mutate: impl FnOnce(&mut ProvenanceBundle),
    expected_substrings: &[&str],
    ctx: &str,
) {
    let mut mutated = f.bundle.clone();
    mutate(&mut mutated);
    let json = serialize_provenance_bundle(&mutated).expect("serialize mutated bundle");
    assert_offline_err(&json, &f.manifest_json, expected_substrings, ctx);
}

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
    assert_eq!(json_report["status"].as_str(), Some("verified"));
    assert_eq!(json_report["writerAclEvaluated"].as_bool(), Some(false));
    assert_eq!(json_report["documentId"].as_str(), Some(DOC_ID));
    assert_eq!(json_report["updates"].as_array().map(Vec::len), Some(2));

    // Omitting external trust manifest uses embedded manifest and MUST report `verified_unpinned`.
    let unpinned = verify_provenance_bundle_offline(
        &f.bundle_json,
        None,
        Some(f.witnessed_ts_final + 10),
        false,
    )
    .expect("embedded manifest verification should succeed with explicit unpinned status");
    assert!(unpinned.used_embedded_trust_manifest);
    let unpinned_json = verify_provenance_report_to_json(&unpinned);
    assert_eq!(unpinned_json["status"].as_str(), Some("verified_unpinned"));
    assert_eq!(
        unpinned_json["usedEmbeddedTrustManifest"].as_bool(),
        Some(true)
    );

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
    assert_mutated_bundle_err(
        &f,
        |b| {
            let mut pt = decode_canonical_base64(&b.updates[0].plaintext_base64).expect("pt");
            pt[0] ^= 0x01;
            b.updates[0].plaintext_base64 = encode_canonical_base64(&pt);
        },
        &["plaintextHash does not match keyed HMAC"],
        "altered Loro bytes must be refused",
    );

    // 2. Altered WriteHeader field
    assert_mutated_bundle_err(
        &f,
        |b| {
            let mut wh: serde_json::Value =
                serde_json::from_str(&b.updates[0].write_header_json).expect("wh");
            wh["signedAt"] = serde_json::Value::String("2026-06-01T00:09:59.000Z".to_owned());
            b.updates[0].write_header_json =
                crate::sync::artifact_from_json(&wh).expect("wh canon").json;
        },
        &["write header ML-DSA-87 signature verification failed"],
        "altered WriteHeader must be refused",
    );
}

#[test]
fn tlproof_rejects_forged_peer_claim_and_revoked_device() {
    // Forged PeerClaim signature embedded in Loro metadata must fail closed.
    let forged = build_valid_fixture(false, true);
    assert_offline_err(
        &forged.bundle_json,
        &forged.manifest_json,
        &["peer claim ML-DSA-87 signature verification failed"],
        "forged PeerClaim must be refused",
    );

    // Device B revoked in UserDeviceState v3 signing update 2 citing v3 stateHash must fail closed.
    let revoked = build_valid_fixture(true, false);
    assert_offline_err(
        &revoked.bundle_json,
        &revoked.manifest_json,
        &["signer device was not active"],
        "revoked device citing post-revocation stateHash must be refused",
    );
}

#[test]
fn tlproof_rejects_unwitnessed_leaf_tampered_witness_and_stripped_inclusion() {
    let f = build_valid_fixture(false, false);

    // 1. Unwitnessed leaf (witnessedCheckpoint stops before last leaf, even though currentCheckpoint includes it)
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
    let cons: Vec<String> =
        rfc6962_create_consistency_proof(&all_hashes, (f.leaves.len() - 1) as u64)
            .expect("cons")
            .iter()
            .map(|h| encode_lower_hex(h))
            .collect();
    assert_mutated_bundle_err(
        &f,
        |b| {
            b.historical_checkpoints.clear();
            b.transparency_proof.logs[0].witnessed_checkpoint = cp_prev;
            b.transparency_proof.logs[0].witness_consistency_proof = cons;
        },
        &["inclusion proof has extra audit path nodes"],
        "unwitnessed leaf outside witnessedCheckpoint must be refused by strict_witnessed",
    );

    // 2. Tampered witness cosignature
    assert_mutated_bundle_err(
        &f,
        |b| {
            let cosig = &mut b.transparency_proof.logs[0]
                .witnessed_checkpoint
                .witness_cosignatures[0];
            let mut sig = decode_canonical_base64(&cosig.signature).expect("cosig");
            sig[0] ^= 0x80;
            cosig.signature = encode_canonical_base64(&sig);
        },
        &["lacks required distinct valid witness cosignatures"],
        "tampered witness cosignature must be refused",
    );

    // 3. Stripped inclusion proof
    assert_mutated_bundle_err(
        &f,
        |b| {
            b.transparency_proof.logs[0].inclusions.pop();
        },
        &["missing an inclusion proof for a required leaf"],
        "stripped inclusion proof must be refused",
    );
}

#[test]
fn tlproof_rejects_tampered_committed_version_vector_hash_and_url_encodes_log_id() {
    let f = build_valid_fixture(false, false);
    assert_eq!(
        encode_log_id_segment(LOG_ID),
        "transparency.tearleads.com%2Fv1%2Flocal"
    );
    assert_mutated_bundle_err(
        &f,
        |b| {
            b.updates[0].content_head.committed_version_vector_hash = encode_lower_hex(&[0xab; 32]);
        },
        &["missing an inclusion proof for a required leaf"],
        "tampered committedVersionVectorHash must be refused",
    );
}

#[test]
fn export_refuses_missing_content_head_and_missing_witnessed_checkpoint() {
    use std::collections::BTreeMap;

    use super::export_http::{decrypt_export_updates, ingest_checkpoint_response};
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
        ORG_ID,
        &deks,
        &raw_without_content_head,
    )
    .expect_err("export must refuse update missing contentHead");
    assert!(
        err.to_string().contains("document_content_head"),
        "unexpected error: {err}"
    );

    let mut work = make_empty_export_work(Some(LOG_ID.to_owned()), None);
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

#[test]
fn tlproof_rejects_stripped_document_access_manifest() {
    let f = build_valid_fixture(false, false);
    assert_eq!(f.bundle.document_manifests.len(), 1);

    // Clearing all documentManifests fails at the document-manifest anchor check.
    assert_mutated_bundle_err(
        &f,
        |b| b.document_manifests.clear(),
        &["at least one verified document access manifest"],
        "stripping documentManifests must fail closed",
    );

    // Replacing documentManifests with a different valid manifest for DOC_ID still
    // fails closed because the CKB linkSetManifestHash / WriteHeader accessManifestHash
    // is absent from verified documentManifests.
    let mut other_val: serde_json::Value =
        serde_json::from_str(&f.bundle.document_manifests[0]).expect("other");
    other_val["manifest"]["grantRoot"] = serde_json::Value::String(encode_lower_hex(&[0x99; 32]));
    let other_mh = hash_canonical_domain(KeyingHashDomain::AccessManifest, &other_val["manifest"]);
    let other_json = crate::sync::artifact_from_json(&other_val)
        .expect("canon")
        .json;
    let mut swapped = f.bundle.clone();
    swapped.document_manifests = vec![other_json];
    let swapped_json = resign_bundle_with_extra_leaf(
        &f,
        &mut swapped,
        access_manifest_head_leaf(
            TransparencyManifestObjectKind::Document,
            DOC_ID,
            1,
            None,
            other_mh,
        ),
    );
    assert_offline_err(
        &swapped_json,
        &f.manifest_json,
        &["accessManifestHash", "linkSetManifestHash"],
        "unrelated document manifest must fail CKB/WriteHeader manifest binding",
    );
}

#[test]
fn tlproof_rejects_revoked_device_peer_claim_even_with_valid_write_header() {
    let f = build_valid_fixture_with_options(FixtureOptions {
        revoke_dev_b: RevokeDevBMode::PeerClaimOnly,
        ..FixtureOptions::default()
    });
    assert_offline_err(
        &f.bundle_json,
        &f.manifest_json,
        &["not active", "revoked"],
        "PeerClaim citing revoked device at post-revocation stateHash must fail closed",
    );
}

#[test]
fn tlproof_supports_empty_predecessor_dek_epoch_and_rejects_epoch_gap() {
    let f = build_valid_fixture_with_options(FixtureOptions {
        empty_epoch1_rotated_to_epoch2: true,
        ..FixtureOptions::default()
    });
    assert_eq!(f.bundle.content_key_bundles.len(), 2);
    assert!(!f.bundle.content_keys.contains_key(&1));
    assert!(f.bundle.content_keys.contains_key(&2));

    let report = verify_provenance_bundle_offline(
        &f.bundle_json,
        Some(&f.manifest_json),
        Some(f.witnessed_ts_final + 10),
        false,
    )
    .expect("empty epoch 1 -> active epoch 2 bundle must verify cleanly");
    assert_eq!(report.updates.len(), 2);
    assert_eq!(report.updates[0].content_key_epoch, 2);

    // Stripping empty epoch 1 leaves a gap (only epoch 2) -> must fail closed.
    assert_mutated_bundle_err(
        &f,
        |b| {
            b.content_key_bundles.remove(0);
        },
        &["contiguous"],
        "non-contiguous contentKeyBundles must fail closed",
    );
}

#[test]
fn tlproof_accepts_more_than_1024_inclusions_while_online_envelope_parser_refuses() {
    let f = build_valid_fixture_with_options(FixtureOptions {
        extra_padding_leaves: 1_030,
        ..FixtureOptions::default()
    });
    assert!(
        f.bundle.transparency_proof.logs[0].inclusions.len() > 1_024,
        "fixture must exceed online MAX_ENVELOPE_INCLUSIONS (1024)"
    );

    let report = verify_provenance_bundle_offline(
        &f.bundle_json,
        Some(&f.manifest_json),
        Some(f.witnessed_ts_final + 10),
        false,
    )
    .expect(".tlproof bundle with >1024 inclusions must parse and verify cleanly");
    assert_eq!(report.updates.len(), 2);

    // Online envelope parser retains the strict 1,024 per-log cap.
    let env_json =
        encode_transparency_proof_envelope_json(&f.bundle.transparency_proof).expect("enc env");
    assert!(
        parse_transparency_proof_envelope(&env_json).is_err(),
        "online parse_transparency_proof_envelope must still refuse >1024 inclusions"
    );
}

#[test]
fn tlproof_rejects_stripped_principal_policy() {
    let f = build_valid_fixture(false, false);
    assert_eq!(f.bundle.principal_policies.len(), 1);
    assert_mutated_bundle_err(
        &f,
        |b| b.principal_policies.clear(),
        &["referencedPrincipalHead"],
        "stripping cited principalPolicies must fail closed",
    );
}

#[test]
fn tlproof_ignores_foreign_peer_overwrite_of_other_peer_claim() {
    let f = build_valid_fixture_with_options(FixtureOptions {
        foreign_overwrite_peer_a_claim: true,
        ..FixtureOptions::default()
    });
    let mut authors = std::collections::BTreeSet::new();
    collect_peer_claim_authors_from_updates(&f.bundle.updates, &mut authors)
        .expect("export PeerClaim harvest must ignore foreign overwrite of another peer's key");
    assert!(authors.contains(super::test_fixture::ALICE_ID));

    let report = verify_provenance_bundle_offline(
        &f.bundle_json,
        Some(&f.manifest_json),
        Some(f.witnessed_ts_final + 10),
        false,
    )
    .expect("offline verifier must ignore foreign peer overwrite of peerClaim:<other>");
    assert_eq!(report.spans.len(), 2);
    assert_eq!(report.spans[0].authority_kind.as_str(), "authored");
    assert_eq!(report.spans[1].authority_kind.as_str(), "relayed");
}

#[test]
fn tlproof_rejects_stripped_container_and_predecessor_access_manifests() {
    let f = build_valid_fixture_with_options(FixtureOptions {
        doc_manifest_chain: DocManifestChainMode::TwoEpochs,
        ..FixtureOptions::default()
    });
    assert_eq!(f.bundle.container_manifests.len(), 1);
    assert_eq!(f.bundle.document_manifests.len(), 2);
    assert!(
        verify_provenance_bundle_offline(
            &f.bundle_json,
            Some(&f.manifest_json),
            Some(f.witnessed_ts_final + 10),
            false,
        )
        .is_ok(),
        "two-epoch fixture with full container & predecessor manifests must verify"
    );

    // 1. Stripping cited container manifest must fail closed.
    assert_mutated_bundle_err(
        &f,
        |b| b.container_manifests.clear(),
        &["dependencyManifestHash", "containerManifests"],
        "stripping cited containerManifests must fail closed",
    );

    // 2. Stripping epoch-1 predecessor document manifest must fail closed.
    assert_mutated_bundle_err(
        &f,
        |b| {
            b.document_manifests.remove(0);
        },
        &["previousManifestHash"],
        "stripping cited previousManifestHash must fail closed",
    );
}

fn resign_bundle_with_extra_leaf(
    f: &TestFixture,
    bundle: &mut ProvenanceBundle,
    extra_leaf: TransparencyLeaf,
) -> String {
    let mut leaves = f.leaves.clone();
    leaves.push(extra_leaf);
    let cp = sign_witnessed_checkpoint(
        &leaves,
        leaves.len(),
        &f.manifest.global_log.log_ml_dsa87_public_key,
        &f.log_sk,
        &f.witness_seed,
        f.witnessed_ts_final,
        "2026-06-01T00:03:00.000Z",
    );
    let hashes: Vec<[u8; 32]> = leaves.iter().map(|l| l.leaf_hash().expect("lh")).collect();
    bundle.historical_checkpoints.clear();
    bundle.transparency_proof.logs[0].current_checkpoint = cp.clone();
    bundle.transparency_proof.logs[0].witnessed_checkpoint = cp;
    bundle.transparency_proof.logs[0].inclusions = build_inclusion_entries(&hashes);
    serialize_provenance_bundle(bundle).expect("ser forged")
}

struct ForgeManifestInput<'a> {
    template_json: &'a str,
    ev_object_id: &'a str,
    ev_prev_hash: Option<&'a str>,
    man_object_id: &'a str,
    man_epoch: u64,
    man_prev_hash: Option<&'a str>,
}

fn forge_signed_manifest_bundle(
    alpha_sig_sec: &[u8],
    input: &ForgeManifestInput<'_>,
) -> (String, String) {
    let mut val: serde_json::Value = serde_json::from_str(input.template_json).expect("tmpl");
    let mut ev_unsigned = val["event"].clone();
    ev_unsigned.as_object_mut().expect("ev").remove("signature");
    ev_unsigned["objectId"] = serde_json::Value::String(input.ev_object_id.to_owned());
    ev_unsigned["previousManifestHash"] = input.ev_prev_hash.map_or(serde_json::Value::Null, |h| {
        serde_json::Value::String(h.to_owned())
    });
    let sig = sign_canonical_domain(
        KeyingHashDomain::AccessEventSigning,
        &ev_unsigned,
        alpha_sig_sec,
    );
    let mut ev_signed = ev_unsigned;
    ev_signed["signature"] = serde_json::Value::String(sig);
    let ev_hash = hash_canonical_domain(KeyingHashDomain::AccessEvent, &ev_signed);
    val["event"] = ev_signed;
    val["manifest"]["eventHash"] = serde_json::Value::String(ev_hash);
    val["manifest"]["objectId"] = serde_json::Value::String(input.man_object_id.to_owned());
    val["manifest"]["epoch"] = serde_json::json!(input.man_epoch);
    val["manifest"]["previousManifestHash"] =
        input.man_prev_hash.map_or(serde_json::Value::Null, |h| {
            serde_json::Value::String(h.to_owned())
        });
    let mh = hash_canonical_domain(KeyingHashDomain::AccessManifest, &val["manifest"]);
    let json = crate::sync::artifact_from_json(&val).expect("canon").json;
    (json, mh)
}

fn manifest_hash_of(bundle_json: &str) -> String {
    let val: serde_json::Value = serde_json::from_str(bundle_json).expect("manifest json");
    hash_canonical_domain(KeyingHashDomain::AccessManifest, &val["manifest"])
}

fn assert_forged_manifest_rejected(
    f: &TestFixture,
    object_kind: TransparencyManifestObjectKind,
    input: &ForgeManifestInput<'_>,
    expected_substr: &str,
    ctx: &str,
) {
    let (forged_json, forged_mh) = forge_signed_manifest_bundle(&f.alpha_sig_sec, input);
    let mut bundle = f.bundle.clone();
    match object_kind {
        TransparencyManifestObjectKind::Container => bundle.container_manifests.push(forged_json),
        TransparencyManifestObjectKind::Document => bundle.document_manifests.push(forged_json),
    }
    let resigned = resign_bundle_with_extra_leaf(
        f,
        &mut bundle,
        access_manifest_head_leaf(
            object_kind,
            input.man_object_id,
            input.man_epoch,
            input.man_prev_hash,
            forged_mh,
        ),
    );
    assert_offline_err(&resigned, &f.manifest_json, &[expected_substr], ctx);
}

#[test]
fn tlproof_rejects_mismatched_event_object_and_predecessor_in_manifest() {
    let f = build_valid_fixture(false, false);
    let doc_m1_hash = manifest_hash_of(&f.bundle.document_manifests[0]);
    let cases = [
        // Real signed event for a different document paired with a manifest claiming
        // DOC_ID, even with a re-signed witnessed log checkpoint.
        (
            "other-doc-id",
            Some(doc_m1_hash.as_str()),
            "object does not match verified event",
            "manifest paired with signed event for another object must fail closed",
        ),
        // Signed event with a null previousManifestHash, manifest claiming doc_m1_hash.
        (
            DOC_ID,
            None,
            "predecessor does not match verified event",
            "manifest whose predecessor disagrees with signed event must fail closed",
        ),
    ];
    for (ev_object_id, ev_prev_hash, expected_substr, ctx) in cases {
        assert_forged_manifest_rejected(
            &f,
            TransparencyManifestObjectKind::Document,
            &ForgeManifestInput {
                template_json: &f.bundle.document_manifests[0],
                ev_object_id,
                ev_prev_hash,
                man_object_id: DOC_ID,
                man_epoch: 2,
                man_prev_hash: Some(&doc_m1_hash),
            },
            expected_substr,
            ctx,
        );
    }
}

#[test]
fn tlproof_rejects_cross_object_and_epoch_gap_manifest_predecessor() {
    let f = build_valid_fixture(false, false);
    let ctr_m1_hash = manifest_hash_of(&f.bundle.container_manifests[0]);
    let doc_m1_hash = manifest_hash_of(&f.bundle.document_manifests[0]);
    let cases = [
        // Container "ctr-other" epoch 2 citing the fixture container's epoch 1.
        (
            TransparencyManifestObjectKind::Container,
            f.bundle.container_manifests[0].as_str(),
            "ctr-other",
            2_u64,
            ctr_m1_hash.as_str(),
            "different objectId",
            "cross-object previousManifestHash must fail closed",
        ),
        // Document epoch 3 citing epoch 1 directly, skipping epoch 2.
        (
            TransparencyManifestObjectKind::Document,
            f.bundle.document_manifests[0].as_str(),
            DOC_ID,
            3_u64,
            doc_m1_hash.as_str(),
            "increment by 1",
            "manifest skipping an epoch from previousManifestHash must fail closed",
        ),
    ];
    for (object_kind, template_json, object_id, man_epoch, prev_hash, expected_substr, ctx) in cases
    {
        assert_forged_manifest_rejected(
            &f,
            object_kind,
            &ForgeManifestInput {
                template_json,
                ev_object_id: object_id,
                ev_prev_hash: Some(prev_hash),
                man_object_id: object_id,
                man_epoch,
                man_prev_hash: Some(prev_hash),
            },
            expected_substr,
            ctx,
        );
    }
}

#[test]
fn tlproof_rejects_empty_document_manifests() {
    let f = build_valid_fixture(false, false);
    let pop_leaves = vec![f.leaves[0].clone()];
    let cp = sign_witnessed_checkpoint(
        &pop_leaves,
        1,
        &f.manifest.global_log.log_ml_dsa87_public_key,
        &f.log_sk,
        &f.witness_seed,
        f.witnessed_ts_final,
        "2026-06-01T00:03:00.000Z",
    );
    let pop_hash = encode_lower_hex(&f.leaves[0].leaf_hash().expect("pop hash"));
    assert_mutated_bundle_err(
        &f,
        |b| {
            b.user_identities[0].device_state_chain.clear();
            b.principal_policies.clear();
            b.container_manifests.clear();
            b.document_manifests.clear();
            b.content_key_bundles.clear();
            b.content_keys.clear();
            b.updates.clear();
            b.historical_checkpoints.clear();
            let log = &mut b.transparency_proof.logs[0];
            log.current_checkpoint = cp.clone();
            log.witnessed_checkpoint = cp;
            log.witness_consistency_proof.clear();
            log.client_consistency_proof.clear();
            log.client_witness_consistency_proof.clear();
            log.inclusions = vec![TransparencyInclusionProofEntry {
                leaf_hash: pop_hash,
                leaf_index: 0,
                audit_path: Vec::new(),
                canonical_leaf_json: None,
            }];
        },
        &["at least one verified document access manifest"],
        "bundle without any verified document manifest must fail closed",
    );
}
