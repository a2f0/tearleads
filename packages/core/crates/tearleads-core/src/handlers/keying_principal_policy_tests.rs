//! The principal policy methods, called as a client calls them. Each request
//! is built from the arguments of a vector the TypeScript recorded.

use tearleads_proto::v1::{
    ArtifactJson, KeyingVerificationCode, NormalizePrincipalPolicyChainEntryRequest,
    NormalizePrincipalPolicyChainEntryResponse, VerifyPrincipalPolicyChainRequest,
    VerifyPrincipalPolicyChainResponse, normalize_principal_policy_chain_entry_response,
    verify_principal_policy_chain_response::Outcome,
};

use crate::canonical::{CanonicalJson, CanonicalObject, parse_canonical_json};
use crate::handlers::testing::{artifact, assert_malformed, assert_verification_refusal, rpc_call};
use crate::keying::limits::{
    MAX_KEYING_ARTIFACT_JSON_LENGTH, ML_DSA87_PUBLIC_KEY_BYTES, ML_DSA87_SIGNATURE_BYTES,
};

const SIGNATURES: &str = include_str!("../keying/vectors/principal/policy_signatures.jsonl");
const BUNDLES: &str = include_str!("../keying/vectors/principal/policy_bundle.jsonl");
const HELPERS: &str = include_str!("../keying/vectors/principal/policy_helpers.jsonl");

fn method(name: &str) -> String {
    format!("tearleads.core.v1.PrincipalKeyingService/{name}")
}

/// Runs `read` on the arguments of the vector of `file` named `name`.
fn with_arguments<T>(file: &str, name: &str, read: impl Fn(&CanonicalObject<'_>) -> T) -> T {
    file.lines()
        .filter(|line| !line.starts_with('#'))
        .find_map(|line| {
            let parsed = parse_canonical_json(line).unwrap();
            let vector = parsed.as_object().unwrap();
            (vector.get("name").unwrap().as_str() == Some(name))
                .then(|| read(vector.get("args").unwrap().as_object().unwrap()))
        })
        .unwrap_or_else(|| panic!("no vector {name}"))
}

fn text(object: &CanonicalObject<'_>, key: &str) -> String {
    object
        .get(key)
        .map_or_else(|| "null".to_owned(), CanonicalJson::to_canonical_string)
}

/// The request a client sends for a vector's bundle or snapshot, with one
/// signer: `user-admin`, whose key is 2592 bytes of nine.
fn chain_request(file: &str, name: &str, policy: &str) -> VerifyPrincipalPolicyChainRequest {
    with_arguments(file, name, |args| {
        let given = args.get(policy).unwrap().as_object().unwrap();
        let signer = args.get("signerPublicKeys").unwrap().as_array().unwrap();
        let signer = signer.first().unwrap().as_object().unwrap();
        let json = format!(
            r#"{{"previousStates":{},"currentState":{},"currentProjection":{},"currentGrants":{},"signers":[{{"userId":{},"signingKeyFingerprint":{}}}],"externalAuthority":null,"expectedReference":null,"localCheckpoint":null,"currentMemberEnvelopes":{}}}"#,
            text(given, "previousStates"),
            text(given, "currentState"),
            text(given, "currentProjection"),
            text(given, "currentGrants"),
            text(signer, "userId"),
            text(signer, "signingKeyFingerprint"),
            text(given, "currentMemberEnvelopes"),
        );
        let payload = given.get("currentPayload").map(|payload| {
            let ciphertext = payload.as_object().unwrap().get("ciphertext").unwrap();
            ciphertext.as_str().unwrap().as_bytes().to_vec()
        });
        VerifyPrincipalPolicyChainRequest {
            policy: Some(artifact(&json)),
            signer_public_keys: vec![vec![9; ML_DSA87_PUBLIC_KEY_BYTES]],
            current_artifacts: payload.is_some(),
            payload_ciphertext: payload,
        }
    })
}

fn member_added() -> VerifyPrincipalPolicyChainRequest {
    chain_request(
        SIGNATURES,
        "verifyPrincipalPolicySnapshot of a member added",
        "snapshot",
    )
}

fn first_state_bundle() -> VerifyPrincipalPolicyChainRequest {
    chain_request(
        BUNDLES,
        "verifyPrincipalPolicyBundle of a first state",
        "bundle",
    )
}

fn verify(
    request: &VerifyPrincipalPolicyChainRequest,
) -> Result<VerifyPrincipalPolicyChainResponse, tearleads_proto::v1::ErrorResponse> {
    rpc_call(&method("VerifyPrincipalPolicyChain"), request)
}

#[test]
fn a_snapshot_is_answered_with_its_signatures_and_where_each_member_stands() {
    let response = verify(&member_added()).unwrap();
    assert_eq!(response.obligations.len(), 2);
    for obligation in &response.obligations {
        assert_eq!(obligation.signature.len(), ML_DSA87_SIGNATURE_BYTES);
        assert_eq!(obligation.public_key, vec![9; ML_DSA87_PUBLIC_KEY_BYTES]);
    }
    let Some(Outcome::Value(verified)) = response.outcome else {
        panic!("expected a verified chain, got {:?}", response.outcome);
    };
    let orders: Vec<(&[u32], &[u32])> = verified
        .entries
        .iter()
        .map(|order| (order.projection.as_slice(), order.grants.as_slice()))
        .collect();
    assert_eq!(orders, [(&[0][..], &[][..]), (&[0, 1][..], &[][..])]);
}

#[test]
fn a_bundle_is_checked_against_its_payload_and_envelopes_behind_its_signatures() {
    let bundle = first_state_bundle();
    let response = verify(&bundle).unwrap();
    assert_eq!(response.obligations.len(), 1);
    assert!(matches!(response.outcome, Some(Outcome::Value(_))));

    let other_payload = VerifyPrincipalPolicyChainRequest {
        payload_ciphertext: Some(b"other".to_vec()),
        ..bundle.clone()
    };
    let response = verify(&other_payload).unwrap();
    assert_eq!(response.obligations.len(), 1);
    match response.outcome {
        Some(Outcome::Refusal(refusal)) => assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::HashMismatch,
            "principal policy payload hash does not match current state",
        ),
        other => panic!("expected a refusal, got {other:?}"),
    }

    // A payload that held no text is refused, and not hashed as empty.
    let no_payload = VerifyPrincipalPolicyChainRequest {
        payload_ciphertext: None,
        ..bundle.clone()
    };
    match verify(&no_payload).unwrap().outcome {
        Some(Outcome::Refusal(refusal)) => assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::InvalidShape,
            "principal policy payload ciphertext must be a string",
        ),
        other => panic!("expected a refusal, got {other:?}"),
    }

    // The same chain as a snapshot's is not checked against either.
    let snapshot = VerifyPrincipalPolicyChainRequest {
        current_artifacts: false,
        payload_ciphertext: Some(b"other".to_vec()),
        ..bundle
    };
    assert!(matches!(
        verify(&snapshot).unwrap().outcome,
        Some(Outcome::Value(_))
    ));
}

#[test]
fn a_chain_refused_before_its_signatures_names_none() {
    let no_keys = VerifyPrincipalPolicyChainRequest {
        signer_public_keys: Vec::new(),
        ..member_added()
    };
    let response = verify(&no_keys).unwrap();
    assert_eq!(response.obligations.len(), 0);
    match response.outcome {
        Some(Outcome::Refusal(refusal)) => assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::InvalidShape,
            "principal policy signers do not pair with their public keys",
        ),
        other => panic!("expected a refusal, got {other:?}"),
    }
}

#[test]
fn a_chain_request_that_is_not_well_formed_is_an_rpc_error() {
    let request = member_added();
    let missing = VerifyPrincipalPolicyChainRequest {
        policy: None,
        ..request.clone()
    };
    assert_malformed(&verify(&missing).unwrap_err(), "policy is required");
    let no_object = VerifyPrincipalPolicyChainRequest {
        policy: Some(artifact("[]")),
        ..request.clone()
    };
    assert_malformed(&verify(&no_object).unwrap_err(), "policy must be an object");
    // Keys and payload are bounded together, as the artifact is.
    let key = vec![9; ML_DSA87_PUBLIC_KEY_BYTES];
    let heavy = VerifyPrincipalPolicyChainRequest {
        signer_public_keys: vec![
            key;
            MAX_KEYING_ARTIFACT_JSON_LENGTH / ML_DSA87_PUBLIC_KEY_BYTES + 1
        ],
        ..request.clone()
    };
    assert_malformed(
        &verify(&heavy).unwrap_err(),
        "policy carries more keys and payload than a keying request may",
    );
    let long_payload = VerifyPrincipalPolicyChainRequest {
        payload_ciphertext: Some(vec![0; MAX_KEYING_ARTIFACT_JSON_LENGTH]),
        ..request
    };
    assert_malformed(
        &verify(&long_payload).unwrap_err(),
        "policy carries more keys and payload than a keying request may",
    );
}

fn entry_of(name: &str) -> ArtifactJson {
    with_arguments(HELPERS, name, |args| artifact(&text(args, "entry")))
}

fn normalize(
    entry: Option<ArtifactJson>,
) -> Result<NormalizePrincipalPolicyChainEntryResponse, tearleads_proto::v1::ErrorResponse> {
    rpc_call(
        &method("NormalizePrincipalPolicyChainEntry"),
        &NormalizePrincipalPolicyChainEntryRequest { entry },
    )
}

#[test]
fn a_chain_entry_is_answered_with_where_its_members_and_grants_stand() {
    use normalize_principal_policy_chain_entry_response::Outcome;
    let entry = entry_of(
        "normalizePrincipalPolicyStateChainEntry of a state with members and grants out of order",
    );
    match normalize(Some(entry)).unwrap().outcome {
        // Given as user-b, user-admin, user-a, and as container-2, container-1.
        Some(Outcome::Order(order)) => {
            assert_eq!(order.projection, [2, 1, 0]);
            assert_eq!(order.grants, [1, 0]);
        }
        other => panic!("expected an order, got {other:?}"),
    }
}

#[test]
fn a_refused_chain_entry_is_answered_with_its_refusal() {
    use normalize_principal_policy_chain_entry_response::Outcome;
    let entry =
        entry_of("normalizePrincipalPolicyStateChainEntry of a state with another state's hash");
    match normalize(Some(entry)).unwrap().outcome {
        Some(Outcome::Refusal(refusal)) => assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::HashMismatch,
            "principal policy state hash does not match signed state",
        ),
        other => panic!("expected a refusal, got {other:?}"),
    }
    assert_malformed(&normalize(None).unwrap_err(), "entry is required");
}

#[test]
fn resolve_principal_policy_references_and_membership_rpcs_enforce_precedence_and_bounds() {
    use tearleads_proto::v1::{
        CheckPrincipalPolicyMemberRequest, CheckPrincipalPolicyMemberResponse,
        ResolvePrincipalPolicyReferencesRequest, ResolvePrincipalPolicyReferencesResponse,
    };

    let head = |version: u32, hash: &str, fp: &str| {
        format!(
            r#"{{"principalType":"group","principalId":"g-1","version":{version},"keyEpoch":1,"stateHash":"{hash}","keyFingerprint":"{fp}"}}"#
        )
    };
    let h1 = head(1, "aa", "11");
    let h2 = head(2, "bb", "22");
    let h_miss = head(2, "bb", "99");

    let entries = format!("[[0,true,0,{h2}],[0,false,0,{h1}],[1,true,0,{h2}]]");
    let references = format!("[{h2},{h1},{h_miss}]");
    let resolved: ResolvePrincipalPolicyReferencesResponse = rpc_call(
        &method("ResolvePrincipalPolicyReferences"),
        &ResolvePrincipalPolicyReferencesRequest {
            references: Some(artifact(&references)),
            entries: Some(artifact(&entries)),
        },
    )
    .unwrap();
    assert!(resolved.refusal.is_none());
    assert_eq!(resolved.matches.len(), 3);
    // First policy wins for h2, history index 0 for h1, unmatched for wrong keyFingerprint.
    assert!(resolved.matches[0].matched);
    assert_eq!(resolved.matches[0].policy_index, 0);
    assert!(resolved.matches[0].is_current);
    assert!(resolved.matches[1].matched);
    assert_eq!(resolved.matches[1].policy_index, 0);
    assert!(!resolved.matches[1].is_current);
    assert_eq!(resolved.matches[1].history_index, 0);
    assert!(!resolved.matches[2].matched);

    // CheckPrincipalPolicyMember enforces JS === equality.
    let found: CheckPrincipalPolicyMemberResponse = rpc_call(
        &method("CheckPrincipalPolicyMember"),
        &CheckPrincipalPolicyMemberRequest {
            member_user_ids: Some(artifact(r#"["bob","alice"]"#)),
            user_id: Some(artifact(r#""alice""#)),
        },
    )
    .unwrap();
    assert!(found.refusal.is_none());
    assert!(found.is_member);

    let absent: CheckPrincipalPolicyMemberResponse = rpc_call(
        &method("CheckPrincipalPolicyMember"),
        &CheckPrincipalPolicyMemberRequest {
            member_user_ids: Some(artifact(r#"["bob","42"]"#)),
            user_id: Some(artifact("42")),
        },
    )
    .unwrap();
    assert!(absent.refusal.is_none());
    assert!(!absent.is_member);

    // Malformed non-array input returns an in-band error refusal.
    let bad: CheckPrincipalPolicyMemberResponse = rpc_call(
        &method("CheckPrincipalPolicyMember"),
        &CheckPrincipalPolicyMemberRequest {
            member_user_ids: Some(artifact("{}")),
            user_id: Some(artifact(r#""alice""#)),
        },
    )
    .unwrap();
    assert!(bad.refusal.is_some());
}

#[test]
fn principal_policy_directory_evaluates_current_referenced_and_first_match() {
    use crate::keying::principal::policy::{PolicyHeadValue, PrincipalPolicyDirectory};
    use crate::keying::read_artifacts;

    let dir_json = |mode: &str| {
        format!(
            r#"{{"membershipAt":"{mode}","policies":[{{"current":{{"principalType":"group","principalId":"g-1","version":2,"keyEpoch":1,"stateHash":"bb","keyFingerprint":"22"}},"currentMembers":["bob"],"history":[{{"head":{{"principalType":"group","principalId":"g-1","version":1,"keyEpoch":1,"stateHash":"aa","keyFingerprint":"11"}},"members":["alice"]}}]}},{{"current":{{"principalType":"group","principalId":"g-1","version":2,"keyEpoch":1,"stateHash":"bb","keyFingerprint":"22"}},"currentMembers":["alice"],"history":[]}}]}}"#
        )
    };
    let h_old = PolicyHeadValue {
        principal_type: "group",
        principal_id: "g-1".into(),
        version: 1.0,
        key_epoch: 1.0,
        state_hash: "aa",
        key_fingerprint: "11",
    };
    let h_cur = PolicyHeadValue {
        principal_type: "group",
        principal_id: "g-1".into(),
        version: 2.0,
        key_epoch: 1.0,
        state_hash: "bb",
        key_fingerprint: "22",
    };
    let cur_art = artifact(&dir_json("current"));
    let ref_art = artifact(&dir_json("referenced"));
    let alice = artifact(r#""alice""#);
    let bob = artifact(r#""bob""#);
    read_artifacts(
        [
            (Some(&cur_art), "cur"),
            (Some(&ref_art), "ref"),
            (Some(&alice), "alice"),
            (Some(&bob), "bob"),
        ],
        |[cur_v, ref_v, alice_v, bob_v]| {
            let cur_dir = PrincipalPolicyDirectory::read(cur_v)?.unwrap();
            let ref_dir = PrincipalPolicyDirectory::read(ref_v)?.unwrap();
            // First policy decides for h_cur: bob is a member, alice is not (despite 2nd policy).
            assert!(cur_dir.is_referenced_head_member(&h_cur, bob_v));
            assert!(!cur_dir.is_referenced_head_member(&h_cur, alice_v));
            // For h_old: current mode uses currentMembers (bob); referenced mode uses history (alice).
            assert!(cur_dir.is_referenced_head_member(&h_old, bob_v));
            assert!(!cur_dir.is_referenced_head_member(&h_old, alice_v));
            assert!(!ref_dir.is_referenced_head_member(&h_old, bob_v));
            assert!(ref_dir.is_referenced_head_member(&h_old, alice_v));
            Ok(())
        },
    )
    .unwrap()
    .unwrap();
}
