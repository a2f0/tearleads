//! Unit tests for `StepPrincipalPolicy` streaming primitives and detached
//! entry/envelope/payload-hash verification in `entry.rs` and `current.rs`.

use tearleads_proto::v1::{
    StepPrincipalPolicyRequest, StepPrincipalPolicyResponse, step_principal_policy_response,
};

use crate::canonical::parse_canonical_json;
use crate::handlers::testing::{artifact, rpc_call};
use crate::keying::principal::policy::{
    CurrentMutation, PolicyChainEntryInput, PolicyCurrentArtifacts, PolicyCurrentInput,
    normalize_policy_chain_entry, verify_policy_current,
};
use crate::keying::{KeyingVerificationCode, read_artifact};

fn step(json: &str) -> Result<StepPrincipalPolicyResponse, tearleads_proto::v1::ErrorResponse> {
    rpc_call(
        "tearleads.core.v1.PrincipalKeyingService/StepPrincipalPolicy",
        &StepPrincipalPolicyRequest {
            input: Some(artifact(json)),
            public_keys: Vec::new(),
        },
    )
}

fn step_ok(json: &str) -> String {
    let response = step(json).unwrap();
    let Some(step_principal_policy_response::Outcome::Json(text)) = response.outcome else {
        panic!("expected json outcome, got {:?}", response.outcome);
    };
    text
}

fn json_field(json: &str, key: &str) -> String {
    parse_canonical_json(json)
        .unwrap()
        .as_object()
        .unwrap()
        .get(key)
        .unwrap()
        .to_canonical_string()
}

fn json_str(json: &str, key: &str) -> String {
    parse_canonical_json(json)
        .unwrap()
        .as_object()
        .unwrap()
        .get(key)
        .unwrap()
        .as_str()
        .unwrap()
        .to_owned()
}

fn test_envelope(user_id: &str, fp: &str) -> String {
    let kem = format!("{}AAA=", "AAAA".repeat(522));
    let wrapped = format!("{}AA==", "AAAA".repeat(1061));
    format!(
        r#"{{"userId":"{user_id}","userDeviceStateHash":"{fp}","userKeyEpoch":1,"memberKeyFingerprint":"{fp}","kemCipherText":"{kem}","wrappedKey":"{wrapped}"}}"#
    )
}

#[test]
fn projection_streaming_matches_single_shot_and_defers_duplicates() {
    let fp = "a".repeat(64);
    let m1 = format!(r#"{{"userId":"alice","role":"admin","identityBundleFingerprint":"{fp}"}}"#);
    let m2 = format!(r#"{{"userId":"bob","role":"member","identityBundleFingerprint":"{fp}"}}"#);
    let m3 = format!(r#"{{"userId":"carol","role":"admin","identityBundleFingerprint":"{fp}"}}"#);

    let single = step_ok(&format!(
        r#"{{"kind":"projection","items":[{m3},{m1},{m2}],"queryAdminUserIds":["alice","bob"],"more":false}}"#
    ));
    let single_summary = json_field(&single, "summary");

    // Multi-chunk: [m1], then [m2, m3]
    let chunk1 = step_ok(&format!(
        r#"{{"kind":"projection","items":[{m1}],"queryAdminUserIds":["alice","bob"],"more":true}}"#
    ));
    let carry = json_field(&chunk1, "carry");
    let chunk2 = step_ok(&format!(
        r#"{{"kind":"projection","items":[{m3},{m2}],"carry":{carry},"queryAdminUserIds":["alice","bob"],"more":false}}"#
    ));
    assert_eq!(json_field(&chunk2, "summary"), single_summary);
    assert_eq!(json_field(&chunk2, "order"), "[1,0]");

    // Cross-boundary duplicate sets duplicateSeen without failing projection step.
    let dup_c1 = step_ok(&format!(
        r#"{{"kind":"projection","items":[{m1}],"more":true}}"#
    ));
    let dup_carry = json_field(&dup_c1, "carry");
    let dup_c2 = step_ok(&format!(
        r#"{{"kind":"projection","items":[{m1}],"carry":{dup_carry},"more":false}}"#
    ));
    assert_eq!(
        json_field(&json_field(&dup_c2, "summary"), "duplicateSeen"),
        "true"
    );

    // Out-of-order chunk returns RPC InvalidArgument.
    let ooo = step(&format!(
        r#"{{"kind":"projection","items":[{m1}],"carry":{{"projectionState":"{}","membershipState":"{}","lastKey":"carol","count":1}},"more":false}}"#,
        "00".repeat(104),
        "00".repeat(104)
    ));
    assert!(ooo.is_err());
}

#[test]
fn grants_and_envelopes_streaming_match_single_shot_and_defer_refusals() {
    let g1 = r#"{"containerId":"c-1","accessLevel":"read"}"#;
    let g2 = r#"{"containerId":"c-2","accessLevel":"admin"}"#;
    let single_g = step_ok(&format!(
        r#"{{"kind":"grants","items":[{g2},{g1}],"more":false}}"#
    ));
    let gc1 = step_ok(&format!(
        r#"{{"kind":"grants","items":[{g1}],"more":true}}"#
    ));
    let gc2 = step_ok(&format!(
        r#"{{"kind":"grants","items":[{g2}],"carry":{},"more":false}}"#,
        json_field(&gc1, "carry")
    ));
    assert_eq!(
        json_field(&gc2, "summary"),
        json_field(&single_g, "summary")
    );

    // Invalid grant produces a deferred summary.refused instead of immediate refusal.
    let bad_g = step_ok(
        r#"{"kind":"grants","items":[{"containerId":"","accessLevel":"read"}],"more":false}"#,
    );
    assert_ne!(json_str(&json_field(&bad_g, "summary"), "refused"), "");

    let fp = "b".repeat(64);
    let e1 = test_envelope("alice", &fp);
    let e2 = test_envelope("bob", &fp);
    let single_e = step_ok(&format!(
        r#"{{"kind":"member_envelopes","items":[{e2},{e1}],"more":false}}"#
    ));
    let ec1 = step_ok(&format!(
        r#"{{"kind":"member_envelopes","items":[{e1}],"more":true}}"#
    ));
    let ec2 = step_ok(&format!(
        r#"{{"kind":"member_envelopes","items":[{e2}],"carry":{},"more":false}}"#,
        json_field(&ec1, "carry")
    ));
    let env_summary = json_field(&ec2, "summary");
    assert_eq!(env_summary, json_field(&single_e, "summary"));
    assert_eq!(json_str(&env_summary, "envelopesRoot").len(), 64);
    assert_eq!(json_str(&env_summary, "membersRoot").len(), 64);

    // Duplicate envelope produces deferred refused object.
    let dup_e = step_ok(&format!(
        r#"{{"kind":"member_envelopes","items":[{e1},{e1}],"more":false}}"#
    ));
    let dup_refused = json_field(&json_field(&dup_e, "summary"), "refused");
    assert_ne!(json_str(&dup_refused, "message"), "");
}

#[test]
fn external_authority_step_validates_chunks_and_extracts_admins() {
    let ok = step_ok(
        r#"{"kind":"external_authority","projection":[{"userId":"alice","role":"admin"},{"userId":"bob","role":"member"}],"querySigners":["alice","bob"]}"#,
    );
    assert_eq!(json_field(&ok, "matchedAdmins"), r#"["alice"]"#);

    let bad = step(
        r#"{"kind":"external_authority","projection":[{"userId":"alice","role":123}],"querySigners":["alice"]}"#,
    )
    .unwrap();
    match bad.outcome {
        Some(step_principal_policy_response::Outcome::Refusal(refusal)) => {
            assert_eq!(
                refusal.code,
                tearleads_proto::v1::KeyingVerificationCode::InvalidShape as i32
            );
        }
        other => panic!("expected refusal, got {other:?}"),
    }
}

fn detached_fixture() -> (String, String, String, String, String, String) {
    let fp = "c".repeat(64);
    let m1 = format!(r#"{{"userId":"alice","role":"admin","identityBundleFingerprint":"{fp}"}}"#);
    let g1 = r#"{"containerId":"c-1","accessLevel":"read"}"#;
    let e1 = test_envelope("alice", &fp);
    let proj_s = json_field(
        &step_ok(&format!(
            r#"{{"kind":"projection","items":[{m1}],"queryAdminUserIds":["alice"],"more":false}}"#
        )),
        "summary",
    );
    let grant_s = json_field(
        &step_ok(&format!(
            r#"{{"kind":"grants","items":[{g1}],"more":false}}"#
        )),
        "summary",
    );
    let env_s = json_field(
        &step_ok(&format!(
            r#"{{"kind":"member_envelopes","items":[{e1}],"more":false}}"#
        )),
        "summary",
    );
    let payload_hash = crate::encode_lower_hex(&crate::hash::sha256_bytes(b"cipher-1"));
    let encap_pub = format!("{}AAA=", "AAAA".repeat(522));
    let key_fp = crate::encode_lower_hex(&crate::hash::sha256_bytes(&[0_u8; 1568]));

    let unsigned = format!(
        r#"{{"principalType":"group","principalId":"g-1","version":1,"prevStateHash":null,"keyEpoch":1,"encapsulationPublicKey":"{encap_pub}","keyFingerprint":"{key_fp}","membershipMode":"projection","membershipRoot":"{}","memberEnvelopesRoot":"{}","projectionRoot":"{}","grantRoot":"{}","payloadCiphertextHash":"{payload_hash}","memberCount":1,"grantCount":1,"externalAuthority":null,"signedAt":"2026-04-26T00:00:00.000Z","signerDeviceId":"d-1","signerUserId":"alice","signerUserKeyFingerprint":"{fp}"}}"#,
        json_str(&proj_s, "membershipRoot"),
        json_str(&env_s, "envelopesRoot"),
        json_str(&proj_s, "projectionRoot"),
        json_str(&grant_s, "grantRoot"),
    );
    let state_hash = read_artifact(Some(&artifact(&unsigned)), "state", |v| {
        crate::keying::principal::PrincipalState::normalize(v)
            .map(|s| crate::encode_lower_hex(&s.hash()))
    })
    .unwrap()
    .unwrap();
    let state = format!(
        r#"{},"stateHash":"{state_hash}","signature":"sig"}}"#,
        unsigned.trim_end_matches('}')
    );

    (state, state_hash, proj_s, grant_s, env_s, payload_hash)
}

#[test]
fn detached_entry_and_current_verify() {
    let (state, state_hash, proj_s, grant_s, env_s, payload_hash) = detached_fixture();
    let full = format!(
        r#"{{"entry":{{"state":{state},"detachedProjection":{proj_s},"detachedGrants":{grant_s}}},"memberEnvelopes":{{"principalType":"group","principalId":"g-1","stateHash":"{state_hash}","epoch":1,"detachedEnvelopes":{env_s}}},"mutation":{{"signerUserId":"alice","externalAuthority":null,"latestAuthority":null}}}}"#
    );
    read_artifact(Some(&artifact(&full)), "full", |v| {
        let rec = v.as_record().unwrap();
        let entry = PolicyChainEntryInput::of(rec.get("entry")).unwrap();
        let mut_rec = rec.get("mutation").as_record().unwrap();
        let verified = verify_policy_current(&PolicyCurrentInput {
            entry,
            expected: None,
            mutation: Some(CurrentMutation {
                signer_user_id: mut_rec.get("signerUserId"),
                external_authority: mut_rec.get("externalAuthority"),
                latest_authority: None,
            }),
            artifacts: PolicyCurrentArtifacts {
                payload_ciphertext: None,
                payload_ciphertext_hash: Some(&payload_hash),
                member_envelopes: rec.get("memberEnvelopes"),
            },
        })
        .unwrap()
        .unwrap();
        assert_eq!(verified.member_count, 1);
        assert!(verified.is_admin("alice"));
        assert!(!verified.is_admin("bob"));
        Ok(())
    })
    .unwrap()
    .unwrap();
}

#[test]
fn detached_refusal_precedence_matches_inline() {
    let (state, state_hash, proj_s, grant_s, _env_s, payload_hash) = detached_fixture();
    // Refusal precedence: bad stateHash wins over deferred duplicateSeen AND deferred grant refusal.
    let bad_state = state.replace(&state_hash, &"0".repeat(64));
    let dup_proj = proj_s.replace("false", "true");
    let bad_grant = r#"{"refused":"bad grant"}"#;
    let bad_entry = format!(
        r#"{{"state":{bad_state},"detachedProjection":{dup_proj},"detachedGrants":{bad_grant}}}"#
    );
    read_artifact(Some(&artifact(&bad_entry)), "entry", |v| {
        let err = normalize_policy_chain_entry(PolicyChainEntryInput::of(v).unwrap()).unwrap_err();
        assert_eq!(
            err.verification_code(),
            Some(KeyingVerificationCode::HashMismatch)
        );
        Ok(())
    })
    .unwrap()
    .unwrap();

    // Refusal precedence: envelope header principal mismatch wins over deferred envelope refusal.
    let bad_env = format!(
        r#"{{"entry":{{"state":{state},"detachedProjection":{proj_s},"detachedGrants":{grant_s}}},"memberEnvelopes":{{"principalType":"group","principalId":"other","stateHash":"{state_hash}","epoch":1,"detachedEnvelopes":{{"refused":{{"code":"invalid_shape","message":"bad env"}}}}}}}}"#
    );
    read_artifact(Some(&artifact(&bad_env)), "bad_env", |v| {
        let rec = v.as_record().unwrap();
        let err = verify_policy_current(&PolicyCurrentInput {
            entry: PolicyChainEntryInput::of(rec.get("entry")).unwrap(),
            expected: None,
            mutation: None,
            artifacts: PolicyCurrentArtifacts {
                payload_ciphertext: None,
                payload_ciphertext_hash: Some(&payload_hash),
                member_envelopes: rec.get("memberEnvelopes"),
            },
        })
        .unwrap()
        .unwrap_err();
        assert_eq!(
            err.verification_code(),
            Some(KeyingVerificationCode::ObjectMismatch)
        );
        Ok(())
    })
    .unwrap()
    .unwrap();

    // Fail closed: chain walk refuses detached entries until Slice 5 adds
    // streamed transition checks.
    let detached_chain = format!(
        r#"{{"entry":{{"state":{state},"detachedProjection":{proj_s},"detachedGrants":{grant_s}}}}}"#
    );
    read_artifact(Some(&artifact(&detached_chain)), "chain", |v| {
        let rec = v.as_record().unwrap();
        let entry =
            normalize_policy_chain_entry(PolicyChainEntryInput::of(rec.get("entry")).unwrap())
                .unwrap();
        let authority = crate::keying::principal::policy::ExternalAuthority::default();
        let mut walk = crate::keying::principal::policy::PolicyChainWalk::from_genesis(
            crate::keying::principal::policy::PolicyChainPrincipal {
                principal_type: Some("group"),
                principal_id: Some("g-1"),
            },
            &authority,
        );
        let err = walk.admit(&entry, None).unwrap_err();
        assert_eq!(
            err.message,
            "detached policy entries require streamed chain transitions"
        );
        Ok(())
    })
    .unwrap()
    .unwrap();
}
