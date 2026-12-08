//! Unit and adversarial security tests for detached chain transitions
//! (`projection_diff`, `grants_diff`), detached `signer_keys`, and required
//! user queries in `PolicyChainWalk`.

use tearleads_proto::v1::{
    StepPrincipalPolicyRequest, StepPrincipalPolicyResponse, step_principal_policy_response,
};

use crate::canonical::parse_canonical_json;
use crate::handlers::testing::{artifact, rpc_call};
use crate::keying::base64::decode_canonical_base64;
use crate::keying::principal::policy::{
    ExternalAuthority, PolicyChainEntryInput, PolicyChainPrincipal, PolicyChainWalk,
    PolicySignerKeys, normalize_policy_chain_entry,
};
use crate::keying::{KeyingRefusal, KeyingVerificationCode, read_artifact};
use crate::{encode_lower_hex, hash::sha256_bytes};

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

fn stream_steps<T>(chunks: &[T], make_req: impl Fn(&T, &str, bool) -> String) -> String {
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

fn stream_diff(kind: &str, chunks: &[(&str, &str)]) -> String {
    stream_steps(chunks, |(prev, curr), carry, more| {
        format!(r#"{{"kind":"{kind}","prev":[{prev}],"curr":[{curr}]{carry},"more":{more}}}"#)
    })
}

fn root_of(
    items: &[String],
    f: impl FnOnce(crate::keying::JsValue<'_>) -> crate::keying::KeyingResult<[u8; 32]>,
) -> String {
    let json = format!("[{}]", items.join(","));
    let digest = read_artifact(Some(&artifact(&json)), "items", f)
        .unwrap()
        .unwrap();
    encode_lower_hex(&digest)
}

struct StateData {
    state: String,
    hash: String,
    members: Vec<String>,
    grants: Vec<String>,
}

struct StateSpec<'a> {
    version: u32,
    key_epoch: u32,
    key_byte: u8,
    prev_hash: Option<&'a str>,
    members: &'a [(&'a str, &'a str, &'a str)],
    grants: &'a [(&'a str, &'a str)],
    signer: &'a str,
    ext_auth: Option<&'a str>,
}

fn build_state(spec: &StateSpec<'_>) -> StateData {
    use crate::keying::principal::{
        principal_container_grant_root, principal_member_envelopes_root, principal_membership_root,
        principal_projection_root,
    };
    let members: Vec<String> = spec
        .members
        .iter()
        .map(|(u, r, fp)| {
            format!(r#"{{"userId":"{u}","role":"{r}","identityBundleFingerprint":"{fp}"}}"#)
        })
        .collect();
    let u_items: Vec<String> = spec
        .members
        .iter()
        .map(|(u, _, _)| format!(r#"{{"userId":"{u}"}}"#))
        .collect();
    let grants: Vec<String> = spec
        .grants
        .iter()
        .map(|(c, a)| format!(r#"{{"containerId":"{c}","accessLevel":"{a}"}}"#))
        .collect();
    let kem = format!(
        "{}AAA=",
        if spec.key_byte == 0 { "AAAA" } else { "BBBB" }.repeat(522)
    );
    let unsigned = format!(
        r#"{{"principalType":"group","principalId":"g-1","version":{},"prevStateHash":{},"keyEpoch":{},"encapsulationPublicKey":"{kem}","keyFingerprint":"{}","membershipMode":"projection","membershipRoot":"{}","memberEnvelopesRoot":"{}","projectionRoot":"{}","grantRoot":"{}","payloadCiphertextHash":"{}","memberCount":{},"grantCount":{},"externalAuthority":{},"signedAt":"2026-04-26T00:00:00.000Z","signerDeviceId":"d-1","signerUserId":"{}","signerUserKeyFingerprint":"{}"}}"#,
        spec.version,
        spec.prev_hash
            .map_or_else(|| "null".to_owned(), |h| format!(r#""{h}""#)),
        spec.key_epoch,
        encode_lower_hex(&sha256_bytes(&decode_canonical_base64(&kem).unwrap())),
        root_of(&u_items, principal_membership_root),
        root_of(&[], principal_member_envelopes_root),
        root_of(&members, principal_projection_root),
        root_of(&grants, principal_container_grant_root),
        encode_lower_hex(&sha256_bytes(b"cipher")),
        members.len(),
        grants.len(),
        spec.ext_auth.unwrap_or("null"),
        spec.signer,
        "c".repeat(64)
    );
    let hash = read_artifact(Some(&artifact(&unsigned)), "state", |v| {
        crate::keying::principal::PrincipalState::normalize(v).map(|s| encode_lower_hex(&s.hash()))
    })
    .unwrap()
    .unwrap();
    let state = format!(
        r#"{},"stateHash":"{hash}","signature":"sig"}}"#,
        unsigned.trim_end_matches('}')
    );
    StateData {
        state,
        hash,
        members,
        grants,
    }
}

fn detached_entry(
    data: &StateData,
    query: &str,
    pdiff: Option<&str>,
    gdiff: Option<&str>,
) -> String {
    let m_joined = data.members.join(",");
    let g_joined = data.grants.join(",");
    let ph = stream_steps(&[m_joined.as_str()], |c, carry, more| {
        format!(
            r#"{{"kind":"projection","items":[{c}],"queryUserIds":[{query}]{carry},"more":{more}}}"#
        )
    });
    let gh = stream_steps(&[g_joined.as_str()], |c, carry, more| {
        format!(r#"{{"kind":"grants","items":[{c}]{carry},"more":{more}}}"#)
    });
    let pd = pdiff.map_or_else(String::new, |h| {
        format!(r#","detachedProjectionDiff":"{h}""#)
    });
    let gd = gdiff.map_or_else(String::new, |h| format!(r#","detachedGrantsDiff":"{h}""#));
    format!(
        r#"{{"state":{},"detachedProjection":"{ph}","detachedGrants":"{gh}"{pd}{gd}}}"#,
        data.state
    )
}

fn walk_two(e1_json: &str, e2_json: &str, auth_json: &str) -> Result<(), KeyingRefusal> {
    let bundle = format!(r#"{{"e1":{e1_json},"e2":{e2_json},"auth":{auth_json}}}"#);
    let mut res = Ok(());
    read_artifact(Some(&artifact(&bundle)), "b", |v| {
        let rec = v.as_record().unwrap();
        let auth = ExternalAuthority::read(rec.get("auth")).unwrap();
        let e1 = normalize_policy_chain_entry(PolicyChainEntryInput::of(rec.get("e1")).unwrap())
            .unwrap();
        let e2 = normalize_policy_chain_entry(PolicyChainEntryInput::of(rec.get("e2")).unwrap())
            .unwrap();
        let mut walk = PolicyChainWalk::from_genesis(
            PolicyChainPrincipal {
                principal_type: Some("group"),
                principal_id: Some("g-1"),
            },
            &auth,
        );
        walk.admit(&e1, None).unwrap();
        res = walk.admit(&e2, Some(&e1));
        Ok(())
    })
    .unwrap()
    .unwrap();
    res
}

fn build_v1(members: &[(&str, &str, &str)], grants: &[(&str, &str)]) -> StateData {
    build_state(&StateSpec {
        version: 1,
        key_epoch: 1,
        key_byte: 0,
        prev_hash: None,
        members,
        grants,
        signer: "alice",
        ext_auth: None,
    })
}

fn build_v2(
    prev_hash: &str,
    epoch_key: (u32, u8),
    members: &[(&str, &str, &str)],
    grants: &[(&str, &str)],
    signer: &str,
    ext_auth: Option<&str>,
) -> StateData {
    build_state(&StateSpec {
        version: 2,
        key_epoch: epoch_key.0,
        key_byte: epoch_key.1,
        prev_hash: Some(prev_hash),
        members,
        grants,
        signer,
        ext_auth,
    })
}

fn alice_err(s1: &StateData, s2: &StateData, pd: Option<&str>, gd: Option<&str>) -> KeyingRefusal {
    walk_two(
        &detached_entry(s1, r#""alice""#, None, None),
        &detached_entry(s2, r#""alice""#, pd, gd),
        "null",
    )
    .unwrap_err()
}

#[test]
fn multi_chunk_projection_diffs_enforce_add_demotion_and_identity() {
    let (fp1, fp2) = ("1".repeat(64), "2".repeat(64));
    let g_both = &[("c-1", "read"), ("c-2", "admin")];
    let s1 = build_v1(&[("alice", "admin", &fp1), ("bob", "admin", &fp1)], g_both);

    let added = build_v2(
        &s1.hash,
        (1, 0),
        &[
            ("alice", "admin", &fp1),
            ("bob", "admin", &fp1),
            ("carol", "member", &fp1),
        ],
        g_both,
        "alice",
        None,
    );
    let p_pair = format!("{},{}", s1.members[0], s1.members[1]);
    let c_pair = format!("{},{}", added.members[0], added.members[1]);
    let diff_add = stream_diff(
        "projection_diff",
        &[(&p_pair, &c_pair), ("", &added.members[2])],
    );
    assert_eq!(
        walk_two(
            &detached_entry(&s1, r#""alice""#, None, None),
            &detached_entry(&added, r#""alice""#, Some(&diff_add), None),
            "null"
        ),
        Ok(())
    );

    let demoted = build_v2(
        &s1.hash,
        (1, 0),
        &[("alice", "admin", &fp1), ("bob", "member", &fp1)],
        g_both,
        "alice",
        None,
    );
    let d_dem = stream_diff(
        "projection_diff",
        &[
            (&s1.members[0], &demoted.members[0]),
            (&s1.members[1], &demoted.members[1]),
        ],
    );
    assert_eq!(
        alice_err(&s1, &demoted, Some(&d_dem), None).verification_code(),
        Some(KeyingVerificationCode::KeyEpochReuse)
    );

    let rotated_id = build_v2(
        &s1.hash,
        (2, 1),
        &[("alice", "admin", &fp1), ("bob", "admin", &fp2)],
        &[("c-1", "read")],
        "alice",
        None,
    );
    let d_id = stream_diff(
        "projection_diff",
        &[
            (&s1.members[0], &rotated_id.members[0]),
            (&s1.members[1], &rotated_id.members[1]),
        ],
    );
    assert_eq!(
        alice_err(&s1, &rotated_id, Some(&d_id), None).verification_code(),
        Some(KeyingVerificationCode::HashMismatch)
    );
}

#[test]
fn multi_chunk_grants_diff_enforces_grant_removal_without_rotation() {
    let fp1 = "1".repeat(64);
    let s1 = build_v1(
        &[("alice", "admin", &fp1), ("bob", "admin", &fp1)],
        &[("c-1", "read"), ("c-2", "admin")],
    );
    let dropped = build_v2(
        &s1.hash,
        (1, 0),
        &[("alice", "admin", &fp1), ("bob", "admin", &fp1)],
        &[("c-1", "read")],
        "alice",
        None,
    );
    let g_drop = stream_diff(
        "grants_diff",
        &[(&s1.grants[0], &dropped.grants[0]), (&s1.grants[1], "")],
    );
    assert_eq!(
        alice_err(&s1, &dropped, None, Some(&g_drop)).verification_code(),
        Some(KeyingVerificationCode::KeyEpochReuse)
    );
}

#[test]
fn forged_mismatched_missing_and_cross_kind_diffs_fail_closed() {
    let fp1 = "1".repeat(64);
    let s1 = build_v1(
        &[("alice", "admin", &fp1), ("bob", "admin", &fp1)],
        &[("c-1", "read"), ("c-2", "admin")],
    );
    let s2 = build_v2(
        &s1.hash,
        (1, 0),
        &[("alice", "admin", &fp1)],
        &[("c-1", "read")],
        "alice",
        None,
    );

    assert!(
        alice_err(&s1, &s2, None, None)
            .message
            .contains("requires diff handle")
    );
    let fake = stream_diff("projection_diff", &[(&s2.members[0], &s2.members[0])]);
    assert!(
        alice_err(&s1, &s2, Some(&fake), None)
            .message
            .contains("roots do not match")
    );
    let g_handle = stream_diff("grants_diff", &[(&s1.grants[0], &s2.grants[0])]);
    assert!(
        alice_err(&s1, &s2, Some(&g_handle), None)
            .message
            .contains("unknown or consumed")
    );
    let c1 = step_ok(&format!(
        r#"{{"kind":"projection_diff","prev":[{}],"curr":[],"more":true}}"#,
        s1.members[0]
    ));
    let split = json_str(
        &step_ok(&format!(
            r#"{{"kind":"projection_diff","prev":[],"curr":[{}],"carry":"{}","more":false}}"#,
            s1.members[0],
            json_str(&c1, "carry")
        )),
        "summary",
    );
    assert!(
        alice_err(&s1, &s2, Some(&split), None)
            .message
            .contains("duplicate")
    );
}

#[test]
fn unqueried_direct_admin_citing_external_authority_fails_closed() {
    let fp1 = "1".repeat(64);
    let g_both = &[("c-1", "read"), ("c-2", "admin")];
    let s1 = build_v1(&[("alice", "admin", &fp1), ("bob", "admin", &fp1)], g_both);
    let head = format!(
        r#"{{"principalType":"group","principalId":"admins","version":1,"keyEpoch":1,"stateHash":"{fp1}","keyFingerprint":"{fp1}"}}"#
    );
    let auth = format!(
        r#"{{"currentHead":{head},"states":[{{"head":{head},"projection":[{{"userId":"bob","role":"admin"}}]}}]}}"#
    );
    let cited = build_v2(
        &s1.hash,
        (1, 0),
        &[("alice", "admin", &fp1), ("bob", "admin", &fp1)],
        g_both,
        "bob",
        Some(&head),
    );
    let missing_q = walk_two(
        &detached_entry(&s1, r#""alice""#, None, None),
        &detached_entry(&cited, r#""bob""#, None, None),
        &auth,
    )
    .unwrap_err();
    assert!(missing_q.message.contains("did not query required user"));
    let queried = walk_two(
        &detached_entry(&s1, r#""alice","bob""#, None, None),
        &detached_entry(&cited, r#""bob""#, None, None),
        &auth,
    )
    .unwrap_err();
    assert_eq!(
        queried.verification_code(),
        Some(KeyingVerificationCode::InvalidShape)
    );
    assert!(queried.message.contains("cannot cite external authority"));
}

#[test]
fn detached_signer_keys_validate_and_enforce_mutual_exclusivity() {
    let pk1 = vec![7_u8; 32];
    let pk2 = vec![8_u8; 32];
    let fp1 = encode_lower_hex(&sha256_bytes(&pk1));
    let fp2 = encode_lower_hex(&sha256_bytes(&pk2));
    let b1 = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=";
    let b2 = "CAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAg=";
    let k1 =
        format!(r#"{{"userId":"u1","signingKeyFingerprint":"{fp1}","publicKeyBase64":"{b1}"}}"#);
    let k2 =
        format!(r#"{{"userId":"u2","signingKeyFingerprint":"{fp2}","publicKeyBase64":"{b2}"}}"#);
    let handle = stream_steps(&[&k1, &k2], |c, carry, more| {
        format!(r#"{{"kind":"signer_keys","items":[{c}]{carry},"more":{more}}}"#)
    });
    let json = format!(r#"{{"h":"{handle}"}}"#);
    read_artifact(Some(&artifact(&json)), "s", |v| {
        let h = v.as_record().unwrap().get("h");
        let err =
            PolicySignerKeys::read_or_detached(v, std::slice::from_ref(&pk1), Some(h)).unwrap_err();
        assert!(err.message.contains("mutually exclusive"));
        let loaded = PolicySignerKeys::read_or_detached(v, &[], Some(h)).unwrap();
        assert_eq!(loaded.key_for("u1", &fp1), Some(pk1.as_slice()));
        assert_eq!(loaded.key_for("u2", &fp2), Some(pk2.as_slice()));
        let err = PolicySignerKeys::read_or_detached(v, &[], Some(h)).unwrap_err();
        assert!(err.message.contains("unknown or consumed"));
        Ok(())
    })
    .unwrap()
    .unwrap();

    let c1 = json_str(
        &step_ok(&format!(
            r#"{{"kind":"signer_keys","items":[{k1}],"more":true}}"#
        )),
        "carry",
    );
    // Summaries must never evict an in-progress streaming carry.
    for _ in 0..325 {
        let _ = step_ok(r#"{"kind":"grants","items":[],"more":false}"#);
    }
    let dup = step(&format!(
        r#"{{"kind":"signer_keys","items":[{k1}],"carry":"{c1}","more":false}}"#
    ))
    .unwrap();
    assert!(matches!(
        dup.outcome,
        Some(step_principal_policy_response::Outcome::Refusal(_))
    ));
}
