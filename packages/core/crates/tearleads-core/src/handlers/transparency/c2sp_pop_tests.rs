//! Encoded RPC tests for `root_identity_pop` signing/verification,
//! dual-signed C2SP checkpoints, and C2SP cosignature line verification
//! through `TransparencyService`.

use tearleads_proto::v1::{
    KeyingVerificationCode as WireCode, ParseC2spCosignatureLineRequest,
    ParseC2spCosignatureLineResponse, SignRootIdentityPopRequest, SignRootIdentityPopResponse,
    SignTransparencyCheckpointRequest, SignTransparencyCheckpointResponse,
    VerifyRootIdentityPopRequest, VerifyRootIdentityPopResponse,
    VerifyTransparencyCheckpointRequest, VerifyTransparencyCheckpointResponse,
    parse_c2sp_cosignature_line_response, sign_root_identity_pop_response,
    sign_transparency_checkpoint_response, verify_root_identity_pop_response,
    verify_transparency_checkpoint_response,
};

use crate::handlers::testing::{assert_malformed, assert_verification_refusal, rpc_call};
use crate::pqc::ml_dsa87_keygen;
use crate::transparency::{
    C2SP_COSIGNATURE_V1_SIG_TYPE, C2SP_ED25519_SIG_TYPE, MAX_TRANSPARENCY_SAFE_INT, c2sp_key_id,
    ed25519_public_key_from_seed, ed25519_sign, format_c2sp_cosignature_line,
    sign_witness_cosignature_ed25519,
};

const SERVICE: &str = "tearleads.core.v1.TransparencyService";

#[test]
fn root_identity_pop_rpcs_sign_verify_and_refuse_cross_domain_or_bad_keys() {
    let (sign_public, sign_secret) = ml_dsa87_keygen(&[0x42u8; 32]).unwrap();
    let recovery_public = vec![0x43u8; 1568];
    let domain = "https://tearleads.com";

    let signed_resp: SignRootIdentityPopResponse = rpc_call(
        &format!("{SERVICE}/SignRootIdentityPop"),
        &SignRootIdentityPopRequest {
            user_id: "user-42".to_owned(),
            identity_trust_domain: domain.to_owned(),
            root_signing_public_key: sign_public.clone(),
            root_signing_secret_key: sign_secret,
            root_recovery_public_key: recovery_public.clone(),
            signed_at: "2026-12-28T20:00:00.000Z".to_owned(),
            randomness: Vec::new(),
            deterministic: true,
        },
    )
    .unwrap();
    let sign_root_identity_pop_response::Outcome::Signed(signed) = signed_resp.outcome.unwrap()
    else {
        panic!("expected signed root_identity_pop");
    };

    let verified_resp: VerifyRootIdentityPopResponse = rpc_call(
        &format!("{SERVICE}/VerifyRootIdentityPop"),
        &VerifyRootIdentityPopRequest {
            signed_json: signed.signed_json.clone(),
            root_signing_public_key: sign_public.clone(),
            root_recovery_public_key: recovery_public.clone(),
            expected_identity_trust_domain: domain.to_owned(),
            expected_user_id: Some("user-42".to_owned()),
        },
    )
    .unwrap();
    let verify_root_identity_pop_response::Outcome::Verified(verified) =
        verified_resp.outcome.unwrap()
    else {
        panic!("expected verified root_identity_pop");
    };
    assert_eq!(verified.statement_hash, signed.statement_hash);
    assert_eq!(verified.leaf_frame_json, signed.leaf_frame_json);
    assert_eq!(verified.rfc6962_leaf_hash, signed.rfc6962_leaf_hash);

    for (rec_key, expected_domain, expected_code, expected_msg) in [
        (
            recovery_public,
            "https://evil.example",
            WireCode::ObjectMismatch,
            "root identity proof of possession.identityTrustDomain does not match expected trust domain",
        ),
        (
            vec![0x43u8; 32],
            domain,
            WireCode::InvalidShape,
            "root identity proof of possession root recovery public key must be 1568 bytes",
        ),
    ] {
        let resp: VerifyRootIdentityPopResponse = rpc_call(
            &format!("{SERVICE}/VerifyRootIdentityPop"),
            &VerifyRootIdentityPopRequest {
                signed_json: signed.signed_json.clone(),
                root_signing_public_key: sign_public.clone(),
                root_recovery_public_key: rec_key,
                expected_identity_trust_domain: expected_domain.to_owned(),
                expected_user_id: Some("user-42".to_owned()),
            },
        )
        .unwrap();
        let verify_root_identity_pop_response::Outcome::Refusal(refusal) = resp.outcome.unwrap()
        else {
            panic!("expected verify refusal");
        };
        assert_verification_refusal(&refusal, expected_code, expected_msg);
    }
}

#[test]
fn sign_root_identity_pop_rpc_refuses_bad_key_lengths_and_keypair_mismatch() {
    let (sign_public, sign_secret) = ml_dsa87_keygen(&[0x42u8; 32]).unwrap();
    let (_, other_secret) = ml_dsa87_keygen(&[0x44u8; 32]).unwrap();
    let recovery_public = vec![0x43u8; 1568];

    for (pub_key, sec_key, rec_key, expected_code, expected_msg) in [
        (
            sign_public.clone(),
            sign_secret.clone(),
            vec![0x43u8; 32],
            WireCode::InvalidShape,
            "root identity proof of possession root recovery public key must be 1568 bytes",
        ),
        (
            vec![0x42u8; 32],
            sign_secret,
            recovery_public.clone(),
            WireCode::InvalidShape,
            "root identity proof of possession root signing public key must be 2592 bytes",
        ),
        (
            sign_public,
            other_secret,
            recovery_public,
            WireCode::SignatureMismatch,
            "root identity proof of possession signature verification failed",
        ),
    ] {
        let resp: SignRootIdentityPopResponse = rpc_call(
            &format!("{SERVICE}/SignRootIdentityPop"),
            &SignRootIdentityPopRequest {
                user_id: "user-42".to_owned(),
                identity_trust_domain: "https://tearleads.com".to_owned(),
                root_signing_public_key: pub_key,
                root_signing_secret_key: sec_key,
                root_recovery_public_key: rec_key,
                signed_at: "2026-12-28T20:00:00.000Z".to_owned(),
                randomness: Vec::new(),
                deterministic: true,
            },
        )
        .unwrap();
        let sign_root_identity_pop_response::Outcome::Refusal(refusal) = resp.outcome.unwrap()
        else {
            panic!("expected sign refusal");
        };
        assert_verification_refusal(&refusal, expected_code, expected_msg);
    }
}

fn sign_test_checkpoint(
    log_public: Vec<u8>,
    log_secret: Vec<u8>,
    c2sp_ed25519_seed: Option<Vec<u8>>,
) -> SignTransparencyCheckpointResponse {
    rpc_call(
        &format!("{SERVICE}/SignTransparencyCheckpoint"),
        &SignTransparencyCheckpointRequest {
            log_id: "transparency.tearleads.com/v1/prod".to_owned(),
            tree_size: 12,
            log_root: vec![0xaa; 32],
            map_root: Some(vec![0xbb; 32]),
            issued_at: "2026-12-28T20:00:00.000Z".to_owned(),
            log_ml_dsa87_public_key: log_public,
            log_ml_dsa87_secret_key: log_secret,
            randomness: Vec::new(),
            deterministic: true,
            c2sp_ed25519_seed,
        },
    )
    .unwrap()
}

#[test]
fn checkpoint_rpcs_sign_verify_and_refuse_missing_or_wrong_keys() {
    let (log_public, log_secret) = ml_dsa87_keygen(&[0x51u8; 32]).unwrap();
    let (_, other_log_secret) = ml_dsa87_keygen(&[0x59u8; 32]).unwrap();
    let c2sp_seed = [0x52u8; 32];
    let c2sp_public = ed25519_public_key_from_seed(&c2sp_seed);
    let wrong_c2sp_public = ed25519_public_key_from_seed(&[0x55u8; 32]);

    let sign_transparency_checkpoint_response::Outcome::Signed(signed) = sign_test_checkpoint(
        log_public.clone(),
        log_secret.clone(),
        Some(c2sp_seed.to_vec()),
    )
    .outcome
    .unwrap() else {
        panic!("expected signed checkpoint");
    };
    let log_id = "transparency.tearleads.com/v1/prod";
    let expected_sig = ed25519_sign(&c2sp_seed, signed.c2sp_note_body.as_bytes());
    let expected_key_id = c2sp_key_id(log_id, C2SP_ED25519_SIG_TYPE, &c2sp_public);
    let mut expected_payload = Vec::with_capacity(4 + 64);
    expected_payload.extend_from_slice(&expected_key_id);
    expected_payload.extend_from_slice(&expected_sig);
    let expected_note = format!(
        "{}\n\u{2014} {log_id} {}\n",
        signed.c2sp_note_body,
        crate::keying::base64::encode_canonical_base64(&expected_payload)
    );
    assert_eq!(
        signed.c2sp_signed_note.as_deref(),
        Some(expected_note.as_str())
    );

    let verify_ok: VerifyTransparencyCheckpointResponse = rpc_call(
        &format!("{SERVICE}/VerifyTransparencyCheckpoint"),
        &VerifyTransparencyCheckpointRequest {
            checkpoint_json: signed.checkpoint_json.clone(),
            log_ml_dsa87_public_key: log_public.clone(),
            c2sp_ed25519_public_key: Some(c2sp_public.to_vec()),
            expected_log_id: Some(log_id.to_owned()),
        },
    )
    .unwrap();
    let verify_transparency_checkpoint_response::Outcome::Verified(verified) =
        verify_ok.outcome.unwrap()
    else {
        panic!("expected verified checkpoint");
    };
    assert_eq!(verified.tree_size, 12);
    assert_eq!(verified.c2sp_note_body, signed.c2sp_note_body);

    let sign_transparency_checkpoint_response::Outcome::Signed(pq_only) =
        sign_test_checkpoint(log_public.clone(), log_secret, None)
            .outcome
            .unwrap()
    else {
        panic!("expected pq-only checkpoint");
    };
    assert!(pq_only.c2sp_signed_note.is_none());

    let sign_transparency_checkpoint_response::Outcome::Refusal(mismatch_refusal) =
        sign_test_checkpoint(log_public.clone(), other_log_secret, None)
            .outcome
            .unwrap()
    else {
        panic!("expected mismatched keypair refusal");
    };
    assert_verification_refusal(
        &mismatch_refusal,
        WireCode::SignatureMismatch,
        "transparency checkpoint ML-DSA-87 signature verification failed",
    );

    assert_verify_checkpoint_refusal(
        pq_only.checkpoint_json,
        log_public.clone(),
        Some(c2sp_public.to_vec()),
        None,
        WireCode::MissingDependency,
        "transparency checkpoint is missing c2spNoteSignature",
    );
    assert_verify_checkpoint_refusal(
        signed.checkpoint_json,
        log_public,
        Some(wrong_c2sp_public.to_vec()),
        None,
        WireCode::SignatureMismatch,
        "transparency checkpoint c2spNoteSignature verification failed",
    );
}

fn assert_verify_checkpoint_refusal(
    checkpoint_json: String,
    log_ml_dsa87_public_key: Vec<u8>,
    c2sp_ed25519_public_key: Option<Vec<u8>>,
    expected_log_id: Option<&str>,
    code: WireCode,
    msg: &str,
) {
    let resp: VerifyTransparencyCheckpointResponse = rpc_call(
        &format!("{SERVICE}/VerifyTransparencyCheckpoint"),
        &VerifyTransparencyCheckpointRequest {
            checkpoint_json,
            log_ml_dsa87_public_key,
            c2sp_ed25519_public_key,
            expected_log_id: expected_log_id.map(str::to_owned),
        },
    )
    .unwrap();
    let verify_transparency_checkpoint_response::Outcome::Refusal(refusal) = resp.outcome.unwrap()
    else {
        panic!("expected checkpoint verify refusal");
    };
    assert_verification_refusal(&refusal, code, msg);
}

#[test]
fn verify_checkpoint_rpc_refuses_mismatched_expected_log_id_and_short_key() {
    let (log_public, log_secret) = ml_dsa87_keygen(&[0x51u8; 32]).unwrap();
    let sign_transparency_checkpoint_response::Outcome::Signed(signed) =
        sign_test_checkpoint(log_public.clone(), log_secret, None)
            .outcome
            .unwrap()
    else {
        panic!("expected signed checkpoint");
    };
    assert_verify_checkpoint_refusal(
        signed.checkpoint_json.clone(),
        log_public,
        None,
        Some("transparency.tearleads.com/v1/staging"),
        WireCode::ObjectMismatch,
        "transparency checkpoint logId does not match expected log",
    );
    assert_verify_checkpoint_refusal(
        signed.checkpoint_json,
        vec![0x51u8; 32],
        None,
        Some("transparency.tearleads.com/v1/prod"),
        WireCode::InvalidShape,
        "transparency log ML-DSA-87 public key length is invalid",
    );
}

fn cosignature_fixture() -> (String, String, [u8; 32], [u8; 4], [u8; 64], String) {
    let (log_public, log_secret) = ml_dsa87_keygen(&[0x51u8; 32]).unwrap();
    let sign_transparency_checkpoint_response::Outcome::Signed(signed) =
        sign_test_checkpoint(log_public, log_secret, Some(vec![0x52u8; 32]))
            .outcome
            .unwrap()
    else {
        panic!("expected signed checkpoint");
    };
    let wit_seed = [0x53u8; 32];
    let wit_public = ed25519_public_key_from_seed(&wit_seed);
    let wit_name = "w1.tearleads.com/v1";
    let cosig = sign_witness_cosignature_ed25519(
        wit_name,
        &wit_seed,
        &signed.c2sp_note_body,
        1_767_000_000,
    )
    .unwrap();
    let sig_arr: [u8; 64] = crate::keying::base64::decode_canonical_base64(&cosig.signature)
        .unwrap()
        .try_into()
        .unwrap();
    let key_id = c2sp_key_id(wit_name, C2SP_COSIGNATURE_V1_SIG_TYPE, &wit_public);
    let line = format_c2sp_cosignature_line(wit_name, key_id, 1_767_000_000, &sig_arr).unwrap();
    (
        signed.c2sp_note_body,
        line,
        wit_public,
        key_id,
        sig_arr,
        cosig.signature,
    )
}

#[test]
fn c2sp_cosignature_line_rpc_verifies_and_refuses_tampering_or_relabeling() {
    let (note_body, line, wit_public, key_id, sig_arr, sig_b64) = cosignature_fixture();
    let wrong_public = ed25519_public_key_from_seed(&[0x55u8; 32]);
    let wit_name = "w1.tearleads.com/v1";

    let verified_resp: ParseC2spCosignatureLineResponse = rpc_call(
        &format!("{SERVICE}/ParseC2spCosignatureLine"),
        &ParseC2spCosignatureLineRequest {
            line: line.clone(),
            note_body: Some(note_body.clone()),
            witness_ed25519_public_key: Some(wit_public.to_vec()),
            expected_witness_id: Some(wit_name.to_owned()),
        },
    )
    .unwrap();
    let parse_c2sp_cosignature_line_response::Outcome::Cosignature(ok) =
        verified_resp.outcome.unwrap()
    else {
        panic!("expected verified cosignature");
    };
    assert_eq!(ok.witness_id, wit_name);
    assert_eq!(ok.timestamp_unix_seconds, 1_767_000_000);
    assert_eq!(ok.signature_base64, sig_b64);

    let mut weak_pk = [0u8; 32];
    weak_pk[0] = 1;
    let mut bad_sig = sig_arr;
    bad_sig[0] ^= 0x01;
    let bad_line = format_c2sp_cosignature_line(wit_name, key_id, 1_767_000_000, &bad_sig).unwrap();
    let spoof_name = "spoof.tearleads.com/v1";
    let spoof_key_id = c2sp_key_id(spoof_name, C2SP_COSIGNATURE_V1_SIG_TYPE, &wit_public);
    let relabeled_line =
        format_c2sp_cosignature_line(spoof_name, spoof_key_id, 1_767_000_000, &sig_arr).unwrap();

    for (test_line, pk, code, msg) in [
        (
            relabeled_line,
            wit_public.to_vec(),
            WireCode::SignerMismatch,
            "C2SP cosignature witness ID does not match expected witness",
        ),
        (
            line.clone(),
            weak_pk.to_vec(),
            WireCode::InvalidShape,
            "witness Ed25519 public key is invalid or small-order",
        ),
        (
            line.clone(),
            wrong_public.to_vec(),
            WireCode::HashMismatch,
            "C2SP cosignature key ID does not match witness public key",
        ),
        (
            bad_line,
            wit_public.to_vec(),
            WireCode::SignatureMismatch,
            "C2SP cosignature Ed25519 signature verification failed",
        ),
    ] {
        let resp: ParseC2spCosignatureLineResponse = rpc_call(
            &format!("{SERVICE}/ParseC2spCosignatureLine"),
            &ParseC2spCosignatureLineRequest {
                line: test_line,
                note_body: Some(note_body.clone()),
                witness_ed25519_public_key: Some(pk),
                expected_witness_id: Some(wit_name.to_owned()),
            },
        )
        .unwrap();
        let parse_c2sp_cosignature_line_response::Outcome::Refusal(refusal) = resp.outcome.unwrap()
        else {
            panic!("expected cosignature refusal");
        };
        assert_verification_refusal(&refusal, code, msg);
    }

    let bad = rpc_call::<_, ParseC2spCosignatureLineResponse>(
        &format!("{SERVICE}/ParseC2spCosignatureLine"),
        &ParseC2spCosignatureLineRequest {
            line,
            note_body: Some("x".to_owned()),
            witness_ed25519_public_key: Some(wit_public.to_vec()),
            expected_witness_id: None,
        },
    )
    .unwrap_err();
    assert_malformed(
        &bad,
        "note_body, witness_ed25519_public_key, and expected_witness_id must all be set when verifying",
    );
}

#[test]
fn c2sp_cosignature_line_rpc_parse_only_and_timestamp_bounds() {
    let (_, line, _, key_id, sig_arr, _) = cosignature_fixture();
    let wit_name = "w1.tearleads.com/v1";
    let parse_only = |raw_line: String| -> ParseC2spCosignatureLineResponse {
        rpc_call(
            &format!("{SERVICE}/ParseC2spCosignatureLine"),
            &ParseC2spCosignatureLineRequest {
                line: raw_line,
                note_body: None,
                witness_ed25519_public_key: None,
                expected_witness_id: None,
            },
        )
        .unwrap()
    };

    assert!(matches!(
        parse_only(line).outcome,
        Some(parse_c2sp_cosignature_line_response::Outcome::Cosignature(ref c))
            if c.witness_id == wit_name
    ));

    let at_max =
        format_c2sp_cosignature_line(wit_name, key_id, MAX_TRANSPARENCY_SAFE_INT, &sig_arr)
            .unwrap();
    assert!(matches!(
        parse_only(at_max).outcome,
        Some(parse_c2sp_cosignature_line_response::Outcome::Cosignature(ref c))
            if c.timestamp_unix_seconds == MAX_TRANSPARENCY_SAFE_INT
    ));

    let over_max =
        format_c2sp_cosignature_line(wit_name, key_id, MAX_TRANSPARENCY_SAFE_INT + 1, &sig_arr)
            .unwrap();
    let parse_c2sp_cosignature_line_response::Outcome::Refusal(refusal) =
        parse_only(over_max).outcome.unwrap()
    else {
        panic!("expected safe-integer refusal");
    };
    assert_verification_refusal(
        &refusal,
        WireCode::InvalidShape,
        "C2SP cosignature timestamp exceeds safe integer bound",
    );
}

fn serialized_test_manifests() -> (String, String) {
    use std::collections::BTreeMap;

    use crate::transparency::{
        GenesisSnapshotAnchor, PinnedWitnessKey, TRANSPARENCY_TRUST_MANIFEST_VERSION,
        TransparencyDeploymentTier, TransparencyTrustManifest, TrustedTransparencyLog,
        WitnessCosignatureAlgorithm, serialize_transparency_trust_manifest,
    };

    let (log_pk, _) = ml_dsa87_keygen(&[0x61u8; 32]).unwrap();
    let witness = |seed: u8, id: &str| PinnedWitnessKey {
        witness_id: id.to_owned(),
        algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
        public_key: ed25519_public_key_from_seed(&[seed; 32]).to_vec(),
    };
    let build = |tier: TransparencyDeploymentTier, witnesses, req, faults| {
        serialize_transparency_trust_manifest(&TransparencyTrustManifest {
            version: TRANSPARENCY_TRUST_MANIFEST_VERSION,
            tier,
            global_log: TrustedTransparencyLog {
                log_id: tier.default_global_log_id().to_owned(),
                log_ml_dsa87_public_key: log_pk.clone(),
                c2sp_ed25519_public_key: None,
                genesis_anchor: GenesisSnapshotAnchor::greenfield(),
                witnesses,
                required_witnesses: req,
                max_colluding_faults: faults,
            },
            org_shards: BTreeMap::new(),
        })
        .unwrap()
    };
    let staging = build(
        TransparencyDeploymentTier::Staging,
        vec![witness(0x11, "w1.tearleads.com/v1")],
        1,
        0,
    );
    let prod = build(
        TransparencyDeploymentTier::Production,
        vec![
            witness(0x21, "w1.tearleads.com/v1"),
            witness(0x22, "w2.tearleads.com/v1"),
            witness(0x23, "w3.tearleads.com/v1"),
            witness(0x24, "w4.tearleads.com/v1"),
        ],
        3,
        1,
    );
    (staging, prod)
}

#[test]
fn validate_transparency_trust_manifest_rpc_enforces_tier_and_core_rules() {
    use tearleads_proto::v1::{
        ValidateTransparencyTrustManifestRequest, ValidateTransparencyTrustManifestResponse,
        validate_transparency_trust_manifest_response,
    };

    let (staging_json, prod_json) = serialized_test_manifests();
    let call = |manifest_json: String, expected_tier: Option<&str>| {
        rpc_call::<_, ValidateTransparencyTrustManifestResponse>(
            &format!("{SERVICE}/ValidateTransparencyTrustManifest"),
            &ValidateTransparencyTrustManifestRequest {
                manifest_json,
                expected_tier: expected_tier.map(str::to_owned),
            },
        )
    };

    let validate_transparency_trust_manifest_response::Outcome::Valid(ok) =
        call(staging_json.clone(), Some("staging"))
            .unwrap()
            .outcome
            .unwrap()
    else {
        panic!("expected valid staging manifest");
    };
    assert_eq!(ok.tier, "staging");
    assert_eq!(ok.global_log_id, "transparency.tearleads.com/v1/staging");
    assert_eq!(ok.org_shard_count, 0);

    let validate_transparency_trust_manifest_response::Outcome::Valid(prod_ok) =
        call(prod_json, Some("prod")).unwrap().outcome.unwrap()
    else {
        panic!("expected valid prod manifest");
    };
    assert_eq!(prod_ok.tier, "prod");

    let validate_transparency_trust_manifest_response::Outcome::Refusal(mismatch) =
        call(staging_json.clone(), Some("prod"))
            .unwrap()
            .outcome
            .unwrap()
    else {
        panic!("expected tier mismatch refusal");
    };
    assert_verification_refusal(
        &mismatch,
        WireCode::ObjectMismatch,
        "transparency trust manifest tier must be \"prod\" (got \"staging\")",
    );

    let validate_transparency_trust_manifest_response::Outcome::Refusal(bad_key) =
        call(
            r#"{"globalLog":{"c2spEd25519PublicKey":null,"genesisAnchor":{"logRoot":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855","sourceCheckpoint":null,"treeSize":0},"logId":"transparency.tearleads.com/v1/prod","logMlDsa87PublicKey":"AAAA","maxColludingFaults":0,"requiredWitnesses":1,"witnesses":[{"algorithm":"ed25519-cosignature-v1","publicKey":"BBBB","witnessId":"w1.tearleads.com/v1"}]},"orgShards":{},"tier":"prod","version":1}"#.to_owned(),
            Some("prod"),
        )
        .unwrap()
        .outcome
        .unwrap()
    else {
        panic!("expected invalid key refusal");
    };
    assert_verification_refusal(
        &bad_key,
        WireCode::InvalidShape,
        "trusted transparency log.logMlDsa87PublicKey must be canonical base64 of 2592 bytes",
    );

    let bad_tier = call(staging_json, Some("production")).unwrap_err();
    assert_malformed(
        &bad_tier,
        "expected_tier must be 'local', 'staging', or 'prod' (got 'production')",
    );
}
