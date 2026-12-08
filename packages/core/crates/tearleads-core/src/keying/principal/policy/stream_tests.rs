//! Unit and security tests for `StepPrincipalPolicy` core-owned streaming
//! handles and detached entry/envelope/payload verification in `entry.rs` and
//! `current.rs`.

use tearleads_proto::v1::{
    StepPrincipalPolicyRequest, StepPrincipalPolicyResponse, step_principal_policy_response,
};

use crate::canonical::parse_canonical_json;
use crate::handlers::testing::{artifact, rpc_call};
use crate::keying::principal::policy::{
    CurrentMutation, ExternalAuthority, PolicyChainEntryInput, PolicyChainPrincipal,
    PolicyChainWalk, PolicyCurrentArtifacts, PolicyCurrentInput, normalize_policy_chain_entry,
    verify_policy_current,
};
use crate::keying::{KeyingRefusal, KeyingVerificationCode, read_artifact};

fn step(json: &str) -> Result<StepPrincipalPolicyResponse, tearleads_proto::v1::ErrorResponse> {
    let req = StepPrincipalPolicyRequest {
        input: Some(artifact(json)),
    };
    rpc_call(
        "tearleads.core.v1.PrincipalKeyingService/StepPrincipalPolicy",
        &req,
    )
}

fn step_ok(json: &str) -> String {
    match step(json).unwrap().outcome {
        Some(step_principal_policy_response::Outcome::Json(text)) => text,
        other => panic!("expected json outcome, got {other:?}"),
    }
}

fn json_val<'a>(json: &'a str, key: &str) -> crate::canonical::CanonicalJson<'a> {
    parse_canonical_json(json)
        .unwrap()
        .as_object()
        .unwrap()
        .get(key)
        .unwrap()
        .clone()
}

fn json_str(json: &str, key: &str) -> String {
    json_val(json, key).as_str().unwrap().to_owned()
}

fn json_field(json: &str, key: &str) -> String {
    json_val(json, key).to_canonical_string()
}

fn test_envelope(user_id: &str, fp: &str) -> String {
    let kem = format!("{}AAA=", "AAAA".repeat(522));
    let wrapped = format!("{}AA==", "AAAA".repeat(1061));
    format!(
        r#"{{"userId":"{user_id}","userDeviceStateHash":"{fp}","userKeyEpoch":1,"memberKeyFingerprint":"{fp}","kemCipherText":"{kem}","wrappedKey":"{wrapped}"}}"#
    )
}

fn member_json(user_id: &str, role: &str, fp: &str) -> String {
    format!(r#"{{"userId":"{user_id}","role":"{role}","identityBundleFingerprint":"{fp}"}}"#)
}

fn stream_steps(chunks: &[&str], make_req: impl Fn(&str, &str, bool) -> String) -> String {
    let mut carry: Option<String> = None;
    for (idx, chunk) in chunks.iter().enumerate() {
        let more = idx + 1 < chunks.len();
        let carry_part = carry
            .as_deref()
            .map_or_else(String::new, |id| format!(r#","carry":"{id}""#));
        let res = step_ok(&make_req(chunk, &carry_part, more));
        if more {
            carry = Some(json_str(&res, "carry"));
        } else {
            return json_str(&res, "summary");
        }
    }
    unreachable!("chunks must be non-empty")
}

fn stream_chunks(kind: &str, chunks: &[&str], extra: &str) -> String {
    stream_steps(chunks, |chunk, carry, more| {
        format!(r#"{{"kind":"{kind}","items":[{chunk}]{extra}{carry},"more":{more}}}"#)
    })
}

fn stream_payload(chunks: &[&str]) -> String {
    stream_steps(chunks, |chunk, carry, more| {
        format!(r#"{{"kind":"payload","text":"{chunk}"{carry},"more":{more}}}"#)
    })
}

struct SignedFixture {
    state: String,
    state_hash: String,
    fp: String,
    m_alice: String,
    g1: String,
    e_alice: String,
}

fn root_of(
    items: &[String],
    f: impl FnOnce(crate::keying::JsValue<'_>) -> crate::keying::KeyingResult<[u8; 32]>,
) -> String {
    let json = format!("[{}]", items.join(","));
    let digest = read_artifact(Some(&artifact(&json)), "items", f)
        .unwrap()
        .unwrap();
    crate::encode_lower_hex(&digest)
}

fn build_fixture(
    members: &[(&str, &str)],
    grants: &[(&str, &str)],
    envelopes_users: &[&str],
    payload: &str,
    counts: (Option<usize>, Option<usize>),
) -> SignedFixture {
    use crate::keying::principal::{
        principal_container_grant_root, principal_member_envelopes_root, principal_membership_root,
        principal_projection_root,
    };
    let fp = "c".repeat(64);
    let m_items: Vec<String> = members
        .iter()
        .map(|(u, r)| member_json(u, r, &fp))
        .collect();
    let u_items: Vec<String> = members
        .iter()
        .map(|(u, _)| format!(r#"{{"userId":"{u}"}}"#))
        .collect();
    let g_items: Vec<String> = grants
        .iter()
        .map(|(c, a)| format!(r#"{{"containerId":"{c}","accessLevel":"{a}"}}"#))
        .collect();
    let e_items: Vec<String> = envelopes_users
        .iter()
        .map(|u| test_envelope(u, &fp))
        .collect();
    let proj_root = root_of(&m_items, principal_projection_root);
    let mem_root = root_of(&u_items, principal_membership_root);
    let grant_root = root_of(&g_items, principal_container_grant_root);
    let env_root = root_of(&e_items, principal_member_envelopes_root);
    let payload_hash = crate::encode_lower_hex(&crate::hash::sha256_bytes(payload.as_bytes()));
    let kem = format!("{}AAA=", "AAAA".repeat(522));
    let key_fp = crate::encode_lower_hex(&crate::hash::sha256_bytes(&[0_u8; 1568]));
    let m_count = counts.0.unwrap_or(members.len());
    let g_count = counts.1.unwrap_or(grants.len());
    let unsigned = format!(
        r#"{{"principalType":"group","principalId":"g-1","version":1,"prevStateHash":null,"keyEpoch":1,"encapsulationPublicKey":"{kem}","keyFingerprint":"{key_fp}","membershipMode":"projection","membershipRoot":"{mem_root}","memberEnvelopesRoot":"{env_root}","projectionRoot":"{proj_root}","grantRoot":"{grant_root}","payloadCiphertextHash":"{payload_hash}","memberCount":{m_count},"grantCount":{g_count},"externalAuthority":null,"signedAt":"2026-04-26T00:00:00.000Z","signerDeviceId":"d-1","signerUserId":"alice","signerUserKeyFingerprint":"{fp}"}}"#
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
    SignedFixture {
        state,
        state_hash,
        m_alice: member_json("alice", "admin", &fp),
        g1: r#"{"containerId":"c-1","accessLevel":"read"}"#.to_owned(),
        e_alice: test_envelope("alice", &fp),
        fp,
    }
}

fn fx_with_counts(counts: (Option<usize>, Option<usize>)) -> SignedFixture {
    build_fixture(
        &[("alice", "admin")],
        &[("c-1", "read")],
        &["alice"],
        "cipher-1",
        counts,
    )
}

fn default_fixture() -> SignedFixture {
    fx_with_counts((None, None))
}

fn normalize_entry_err(entry_json: &str) -> KeyingRefusal {
    let mut out = None;
    read_artifact(Some(&artifact(entry_json)), "entry", |v| {
        out =
            Some(normalize_policy_chain_entry(PolicyChainEntryInput::of(v).unwrap()).unwrap_err());
        Ok(())
    })
    .unwrap()
    .unwrap();
    out.unwrap()
}

fn detached_entry_err(state: &str, proj_h: &str, grant_h: &str) -> KeyingRefusal {
    normalize_entry_err(&format!(
        r#"{{"state":{state},"detachedProjection":"{proj_h}","detachedGrants":"{grant_h}"}}"#
    ))
}

fn verify_current_err(
    fx: &SignedFixture,
    env_h: &str,
    pay_h: &str,
    principal_id: &str,
    inline_payload: Option<&[u8]>,
) -> KeyingRefusal {
    let proj_h = stream_chunks("projection", &[&fx.m_alice], "");
    let grant_h = stream_chunks("grants", &[&fx.g1], "");
    let json = format!(
        r#"{{"entry":{{"state":{},"detachedProjection":"{proj_h}","detachedGrants":"{grant_h}"}},"memberEnvelopes":{{"principalType":"group","principalId":"{principal_id}","stateHash":"{}","epoch":1,"detachedEnvelopes":"{env_h}"}},"detachedPayloadHash":"{pay_h}"}}"#,
        fx.state, fx.state_hash
    );
    let mut out = None;
    read_artifact(Some(&artifact(&json)), "cur", |v| {
        let rec = v.as_record().unwrap();
        let err = verify_policy_current(&PolicyCurrentInput {
            entry: PolicyChainEntryInput::of(rec.get("entry")).unwrap(),
            expected: None,
            mutation: None,
            artifacts: PolicyCurrentArtifacts {
                payload_ciphertext: inline_payload,
                detached_payload_hash: Some(rec.get("detachedPayloadHash")),
                member_envelopes: rec.get("memberEnvelopes"),
            },
        })
        .unwrap()
        .unwrap_err();
        out = Some(err);
        Ok(())
    })
    .unwrap()
    .unwrap();
    out.unwrap()
}

#[test]
fn multi_chunk_streaming_verifies_current_and_rejects_replay_and_out_of_order() {
    let fx = build_fixture(
        &[("alice", "admin"), ("bob", "member")],
        &[("c-1", "read"), ("c-2", "admin")],
        &["alice", "bob"],
        "cipher-part1-part2",
        (None, None),
    );
    let m_bob = member_json("bob", "member", &fx.fp);
    let p_c1 = step_ok(&format!(
        r#"{{"kind":"projection","items":[{}],"queryUserIds":["alice","bob"],"more":true}}"#,
        fx.m_alice
    ));
    let p_carry = json_str(&p_c1, "carry");
    let proj_h = json_str(
        &step_ok(&format!(
            r#"{{"kind":"projection","items":[{m_bob}],"carry":"{p_carry}","queryUserIds":["alice","bob"],"more":false}}"#
        )),
        "summary",
    );
    assert!(
        step(&format!(
            r#"{{"kind":"projection","items":[{m_bob}],"carry":"{p_carry}","more":false}}"#
        ))
        .is_err()
    );
    let ooo_carry = json_str(
        &step_ok(&format!(
            r#"{{"kind":"projection","items":[{m_bob}],"more":true}}"#
        )),
        "carry",
    );
    assert!(
        step(&format!(
            r#"{{"kind":"projection","items":[{}],"carry":"{ooo_carry}","more":false}}"#,
            fx.m_alice
        ))
        .is_err()
    );

    let grant_h = stream_chunks(
        "grants",
        &[&fx.g1, r#"{"containerId":"c-2","accessLevel":"admin"}"#],
        "",
    );
    let env_h = stream_chunks(
        "member_envelopes",
        &[&fx.e_alice, &test_envelope("bob", &fx.fp)],
        "",
    );
    let pay_h = stream_payload(&["cipher-part1-", "part2"]);
    let full = format!(
        r#"{{"entry":{{"state":{},"detachedProjection":"{proj_h}","detachedGrants":"{grant_h}"}},"memberEnvelopes":{{"principalType":"group","principalId":"g-1","stateHash":"{}","epoch":1,"detachedEnvelopes":"{env_h}"}},"detachedPayloadHash":"{pay_h}","mutation":{{"signerUserId":"alice","externalAuthority":null,"latestAuthority":null}}}}"#,
        fx.state, fx.state_hash
    );
    read_artifact(Some(&artifact(&full)), "full", |v| {
        let rec = v.as_record().unwrap();
        let mut_rec = rec.get("mutation").as_record().unwrap();
        let verified = verify_policy_current(&PolicyCurrentInput {
            entry: PolicyChainEntryInput::of(rec.get("entry")).unwrap(),
            expected: None,
            mutation: Some(CurrentMutation {
                signer_user_id: mut_rec.get("signerUserId"),
                external_authority: mut_rec.get("externalAuthority"),
                latest_authority: None,
            }),
            artifacts: PolicyCurrentArtifacts {
                payload_ciphertext: None,
                detached_payload_hash: Some(rec.get("detachedPayloadHash")),
                member_envelopes: rec.get("memberEnvelopes"),
            },
        })
        .unwrap()
        .unwrap();
        assert_eq!(verified.member_count(), 2);
        assert_eq!(verified.is_admin("alice"), Ok(true));
        assert_eq!(verified.is_admin("bob"), Ok(false));
        assert_eq!(verified.bundle_for("alice"), Ok(Some(fx.fp.as_str())));
        assert!(verified.is_admin("unqueried").is_err());
        Ok(())
    })
    .unwrap()
    .unwrap();
    assert!(
        detached_entry_err(&fx.state, &proj_h, &grant_h)
            .message
            .contains("unknown or consumed")
    );
}

#[test]
fn forged_cross_kind_and_mutually_exclusive_detached_inputs_are_refused() {
    let fx = default_fixture();
    let err = normalize_entry_err(&format!(
        r#"{{"state":{},"detachedProjection":{{"projectionRoot":"0","membershipRoot":"0","memberCount":1,"duplicateSeen":false,"matchedAdmins":["attacker"]}},"detachedGrants":"999999"}}"#,
        fx.state
    ));
    assert!(
        err.message
            .contains("detached projection handle is invalid")
    );

    let grant_h = stream_chunks("grants", &[&fx.g1], "");
    let err = detached_entry_err(&fx.state, &grant_h, "999999");
    assert!(
        err.message
            .contains("unknown or consumed detached projection")
    );

    let raw_hash = crate::encode_lower_hex(&crate::hash::sha256_bytes(b"cipher-1"));
    let env_h = stream_chunks("member_envelopes", &[&fx.e_alice], "");
    let err = verify_current_err(&fx, &env_h, &raw_hash, "g-1", None);
    assert!(
        err.message
            .contains("detached payload hash handle is invalid")
    );

    let pay_h = stream_payload(&["cipher-1"]);
    let err = verify_current_err(&fx, &env_h, &pay_h, "g-1", Some(b"cipher-1"));
    assert!(err.message.contains("mutually exclusive"));
}

fn assert_code(err: &KeyingRefusal, code: KeyingVerificationCode, substr: &str) {
    assert_eq!(err.verification_code(), Some(code));
    assert!(err.message.contains(substr), "got: {}", err.message);
}

#[test]
fn detached_payload_envelope_and_count_mismatches_are_refused() {
    let fx = default_fixture();
    let env_h = stream_chunks("member_envelopes", &[&fx.e_alice], "");
    assert_code(
        &verify_current_err(&fx, &env_h, &stream_payload(&["wrong-cipher"]), "g-1", None),
        KeyingVerificationCode::HashMismatch,
        "payload hash",
    );

    let wrong_env = stream_chunks("member_envelopes", &[&test_envelope("bob", &fx.fp)], "");
    assert_code(
        &verify_current_err(&fx, &wrong_env, &stream_payload(&["cipher-1"]), "g-1", None),
        KeyingVerificationCode::HashMismatch,
        "member envelope root",
    );

    let fx_mem = build_fixture(
        &[("alice", "admin")],
        &[("c-1", "read")],
        &["bob"],
        "cipher-1",
        (None, None),
    );
    let e_bob = stream_chunks("member_envelopes", &[&test_envelope("bob", &fx_mem.fp)], "");
    assert_code(
        &verify_current_err(&fx_mem, &e_bob, &stream_payload(&["cipher-1"]), "g-1", None),
        KeyingVerificationCode::HashMismatch,
        "do not match current projection",
    );

    let bad_members = fx_with_counts((Some(2), None));
    assert_code(
        &detached_entry_err(
            &bad_members.state,
            &stream_chunks("projection", &[&bad_members.m_alice], ""),
            &stream_chunks("grants", &[&bad_members.g1], ""),
        ),
        KeyingVerificationCode::InvalidShape,
        "projection count",
    );

    let bad_grants = fx_with_counts((None, Some(2)));
    assert_code(
        &detached_entry_err(
            &bad_grants.state,
            &stream_chunks("projection", &[&bad_grants.m_alice], ""),
            &stream_chunks("grants", &[&bad_grants.g1], ""),
        ),
        KeyingVerificationCode::InvalidShape,
        "grant count",
    );
}

#[test]
fn cross_chunk_duplicates_precedence_and_fail_closed_chain_walk() {
    let fx = default_fixture();
    let dup_grant = stream_chunks("grants", &[&fx.g1, &fx.g1], "");
    assert_code(
        &detached_entry_err(
            &fx.state,
            &stream_chunks("projection", &[&fx.m_alice], ""),
            &dup_grant,
        ),
        KeyingVerificationCode::InvalidShape,
        "duplicate",
    );

    let dup_env = stream_chunks("member_envelopes", &[&fx.e_alice, &fx.e_alice], "");
    assert_code(
        &verify_current_err(&fx, &dup_env, &stream_payload(&["cipher-1"]), "other", None),
        KeyingVerificationCode::ObjectMismatch,
        "member envelopes",
    );
    let err = verify_current_err(&fx, &dup_env, &stream_payload(&["cipher-1"]), "g-1", None);
    assert!(err.message.contains("duplicate"));

    let dup_proj = stream_chunks("projection", &[&fx.m_alice, &fx.m_alice], "");
    let bad_g = stream_chunks(
        "grants",
        &[r#"{"containerId":"","accessLevel":"read"}"#],
        "",
    );
    let bad_state = fx.state.replace(&fx.state_hash, &"0".repeat(64));
    assert_code(
        &detached_entry_err(&bad_state, &dup_proj, &bad_g),
        KeyingVerificationCode::HashMismatch,
        "state hash",
    );

    let ok = step_ok(
        r#"{"kind":"external_authority","projection":[{"userId":"alice","role":"admin"},{"userId":"bob","role":"member"}],"querySigners":["alice","bob"]}"#,
    );
    assert_eq!(json_field(&ok, "matchedAdmins"), r#"["alice"]"#);
    let bad = step(r#"{"kind":"external_authority","projection":[{"userId":"alice","role":123}],"querySigners":["alice"]}"#).unwrap();
    assert!(matches!(
        bad.outcome,
        Some(step_principal_policy_response::Outcome::Refusal(_))
    ));

    // Detached initial entry without querying signer fails closed; with query succeeds.
    let fc_entry = format!(
        r#"{{"state":{},"detachedProjection":"{}","detachedGrants":"{}"}}"#,
        fx.state,
        stream_chunks("projection", &[&fx.m_alice], ""),
        stream_chunks("grants", &[&fx.g1], ""),
    );
    read_artifact(Some(&artifact(&fc_entry)), "fc", |v| {
        let entry = normalize_policy_chain_entry(PolicyChainEntryInput::of(v).unwrap()).unwrap();
        let authority = ExternalAuthority::default();
        let mut walk = PolicyChainWalk::from_genesis(
            PolicyChainPrincipal {
                principal_type: Some("group"),
                principal_id: Some("g-1"),
            },
            &authority,
        );
        let err = walk.admit(&entry, None).unwrap_err();
        assert_eq!(
            err.message,
            "detached projection did not query required user"
        );
        Ok(())
    })
    .unwrap()
    .unwrap();
}
