//! The history index, current-policy, and bundle-history methods, called as
//! a client calls them.

use tearleads_proto::v1::{
    AppendPrincipalHistoryIndexRequest, AppendPrincipalHistoryIndexResponse, ErrorResponse,
    KeyingVerificationCode, ResolvePrincipalHistoryIndexProofRequest,
    ResolvePrincipalHistoryIndexProofResponse, VerifyPrincipalPolicyBundleHistoryRequest,
    VerifyPrincipalPolicyBundleHistoryResponse, VerifyPrincipalPolicyCurrentRequest,
    VerifyPrincipalPolicyCurrentResponse, resolve_principal_history_index_proof_response,
    verify_principal_policy_bundle_history_response, verify_principal_policy_current_response,
};

use crate::canonical::{CanonicalJson, CanonicalObject, parse_canonical_json};
use crate::handlers::testing::{artifact, assert_malformed, assert_verification_refusal, rpc_call};
use crate::hash::sha256_bytes;
use crate::keying::limits::MAX_KEYING_ARTIFACT_JSON_LENGTH;
use crate::transparency::{merkle_root, node_hash};

const CURRENT: &str = include_str!("../keying/vectors/principal/policy_current.jsonl");

fn method(name: &str) -> String {
    format!("tearleads.core.v1.PrincipalKeyingService/{name}")
}

fn hex(digest: &[u8; 32]) -> String {
    crate::encode_lower_hex(digest)
}

fn append(
    request: &AppendPrincipalHistoryIndexRequest,
) -> Result<AppendPrincipalHistoryIndexResponse, ErrorResponse> {
    rpc_call(&method("AppendPrincipalHistoryIndex"), request)
}

#[test]
fn leaves_are_appended_to_a_frontier_and_its_root_answered_when_asked() {
    let leaves: Vec<[u8; 32]> = (0..5_u8).map(|leaf| sha256_bytes(&[leaf])).collect();
    let request = AppendPrincipalHistoryIndexRequest {
        frontier: Vec::new(),
        leaves: leaves[..3].concat(),
        root: false,
    };
    let three = append(&request).unwrap();
    assert_eq!(three.root, None);
    assert_eq!(three.nodes.len(), 96);
    // The rest appended to that frontier is the index of all five.
    let rest = AppendPrincipalHistoryIndexRequest {
        frontier: three.frontier.clone(),
        leaves: leaves[3..].concat(),
        root: true,
    };
    let five = append(&rest).unwrap();
    assert_eq!(five.root, Some(merkle_root(&leaves).to_vec()));
    // No leaves: the root of the frontier as it is.
    let root_only = AppendPrincipalHistoryIndexRequest {
        frontier: five.frontier,
        leaves: Vec::new(),
        root: true,
    };
    assert_eq!(append(&root_only).unwrap().root, five.root);

    let frontier_message = "frontier must hold a hash or nothing at each level";
    let leaves_message = "leaves must hold at most a page of 32-byte leaf hashes";
    for (frontier, leaves, message) in [
        (vec![vec![1; 31]], Vec::new(), frontier_message),
        (vec![Vec::new(); 54], Vec::new(), frontier_message),
        (Vec::new(), vec![0; 33], leaves_message),
        (Vec::new(), vec![0; 32 * 129], leaves_message),
    ] {
        let request = AppendPrincipalHistoryIndexRequest {
            frontier,
            leaves,
            root: true,
        };
        assert_malformed(&append(&request).unwrap_err(), message);
    }
}

fn resolve(walk: &str) -> Result<ResolvePrincipalHistoryIndexProofResponse, ErrorResponse> {
    rpc_call(
        &method("ResolvePrincipalHistoryIndexProof"),
        &ResolvePrincipalHistoryIndexProofRequest {
            walk: Some(artifact(walk)),
        },
    )
}

#[test]
fn a_proof_walk_answers_its_path_and_then_its_proof() {
    use resolve_principal_history_index_proof_response::Outcome;
    let leaves: Vec<[u8; 32]> = (0..3_u8).map(|leaf| sha256_bytes(&[leaf])).collect();
    let pair = node_hash(&leaves[0], &leaves[1]);
    let root = node_hash(&pair, &leaves[2]);
    let walk = |version: u8, nodes: &str| {
        format!(
            r#"{{"rootHash":"{}","treeSize":3,"version":{version}{nodes}}}"#,
            hex(&root)
        )
    };
    // The second state is under the root's left child, and right under that.
    match resolve(&walk(2, "")).unwrap().outcome {
        Some(Outcome::Path(path)) => assert_eq!(path.right, [false, true]),
        other => panic!("expected a path, got {other:?}"),
    }
    let node = |hash: &[u8; 32], left: &[u8; 32], right: &[u8; 32]| {
        format!(
            r#"{{"hash":"{}","leftHash":"{}","rightHash":"{}"}}"#,
            hex(hash),
            hex(left),
            hex(right)
        )
    };
    let top = node(&root, &pair, &leaves[2]);
    let under = node(&pair, &leaves[0], &leaves[1]);
    match resolve(&walk(2, &format!(r#","nodes":[{top},{under}]"#)))
        .unwrap()
        .outcome
    {
        Some(Outcome::Proof(proof)) => {
            assert_eq!(proof.leaf_hash, leaves[1]);
            assert_eq!(proof.audit_path, [leaves[0], leaves[2]].concat());
        }
        other => panic!("expected a proof, got {other:?}"),
    }
    // A store that held only the root's node: the walk is refused there.
    match resolve(&walk(2, &format!(r#","nodes":[{top},null]"#)))
        .unwrap()
        .outcome
    {
        Some(Outcome::Refusal(refusal)) => assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::MissingDependency,
            "principal history index node is missing",
        ),
        other => panic!("expected a refusal, got {other:?}"),
    }
    // Fewer nodes than the walk reads, none of them refused, is no walk.
    assert_malformed(
        &resolve(&walk(2, &format!(r#","nodes":[{top}]"#))).unwrap_err(),
        "nodes holds what the store answered at each level",
    );
    assert_malformed(
        &resolve(&walk(2, &format!(r#","nodes":[{top},{under},{under}]"#))).unwrap_err(),
        "nodes holds what the store answered at each level",
    );
    assert_malformed(
        &resolve(&walk(2, r#","nodes":5"#)).unwrap_err(),
        "nodes must be an array",
    );
    assert_malformed(&resolve("[]").unwrap_err(), "walk must be an object");
}

/// Runs `read` on the arguments of the vector named `name`.
fn with_arguments<T>(name: &str, read: impl Fn(&CanonicalObject<'_>) -> T) -> T {
    CURRENT
        .lines()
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

/// The request for the artifacts of a history's current state, held to
/// themselves: `fields` replaces or adds fields of the `current` object.
fn current_request(fields: &[(&str, &str)]) -> VerifyPrincipalPolicyCurrentRequest {
    with_arguments(
        "verifyPrincipalPolicyCurrent of the current state's artifacts",
        |args| {
            let current = args.get("current").unwrap().as_object().unwrap();
            let state = current.get("currentState").unwrap().as_object().unwrap();
            let entry = format!(
                r#"{{"state":{},"projection":{},"grants":{}}}"#,
                text(current, "currentState"),
                text(current, "currentProjection"),
                text(current, "currentGrants"),
            );
            let expected = format!(
                r#"{{"head":{},"signature":{}}}"#,
                text(current, "currentState"),
                text(state, "signature"),
            );
            let mut held: Vec<(&str, String)> = vec![
                ("entry", entry),
                ("expected", expected),
                ("memberEnvelopes", text(current, "currentMemberEnvelopes")),
            ];
            for (key, value) in fields {
                held.retain(|(name, _)| name != key);
                held.push((key, (*value).to_owned()));
            }
            let fields: Vec<String> = held
                .iter()
                .map(|(key, value)| format!(r#""{key}":{value}"#))
                .collect();
            VerifyPrincipalPolicyCurrentRequest {
                current: Some(artifact(&format!("{{{}}}", fields.join(",")))),
                payload_ciphertext: Some(b"payload".to_vec()),
            }
        },
    )
}

fn verify_current(
    request: &VerifyPrincipalPolicyCurrentRequest,
) -> Result<VerifyPrincipalPolicyCurrentResponse, ErrorResponse> {
    rpc_call(&method("VerifyPrincipalPolicyCurrent"), request)
}

#[test]
fn a_current_state_is_held_to_what_is_expected_and_to_its_artifacts() {
    use verify_principal_policy_current_response::Outcome;
    let refused = |request: &VerifyPrincipalPolicyCurrentRequest, code, message| {
        match verify_current(request).unwrap().outcome {
            Some(Outcome::Refusal(refusal)) => {
                assert_verification_refusal(&refusal, code, message);
            }
            other => panic!("expected a refusal, got {other:?}"),
        }
    };
    match verify_current(&current_request(&[])).unwrap().outcome {
        // Given as user-b, user-admin.
        Some(Outcome::Order(order)) => assert_eq!(order.projection, [1, 0]),
        other => panic!("expected an order, got {other:?}"),
    }
    // The same state under another hash, or with another signature, is not
    // the expected one.
    let (state, hash, signature) = with_arguments(
        "verifyPrincipalPolicyCurrent of the current state's artifacts",
        |args| {
            let current = args.get("current").unwrap().as_object().unwrap();
            let state = current.get("currentState").unwrap().as_object().unwrap();
            (
                text(current, "currentState"),
                text(state, "stateHash"),
                text(state, "signature"),
            )
        },
    );
    let other_hash = format!(r#""{}""#, "ab".repeat(32));
    for expected in [
        format!(
            r#"{{"head":{},"signature":{signature}}}"#,
            state.replace(&hash, &other_hash)
        ),
        format!(r#"{{"head":{state},"signature":"c2ln"}}"#),
    ] {
        refused(
            &current_request(&[("expected", &expected)]),
            KeyingVerificationCode::HashMismatch,
            "current principal policy does not match verified history",
        );
    }
    let other_payload = VerifyPrincipalPolicyCurrentRequest {
        payload_ciphertext: Some(b"other".to_vec()),
        ..current_request(&[])
    };
    refused(
        &other_payload,
        KeyingVerificationCode::HashMismatch,
        "principal policy payload hash does not match current state",
    );
    // A signer who is no admin, with no authority: a mutation is refused.
    let mutation = r#"{"signerUserId":"user-b","latestAuthority":null}"#;
    refused(
        &current_request(&[("mutation", mutation)]),
        KeyingVerificationCode::Unauthorized,
        "group mutation signer is not an authority admin",
    );
    // An authority whose current head is no group's head authorizes no one.
    let head = |kind: &str| {
        format!(
            r#"{{"principalType":"{kind}","principalId":"admins-1","version":3,"keyEpoch":1,"stateHash":"{0}","keyFingerprint":"{0}"}}"#,
            "34".repeat(32)
        )
    };
    let by_authority = |kind: &str| {
        format!(
            r#"{{"signerUserId":"user-x","latestAuthority":null,"externalAuthority":{{"currentHead":{0},"states":[{{"head":{0},"projection":[{{"userId":"user-x","role":"admin"}}]}}]}}}}"#,
            head(kind)
        )
    };
    assert!(matches!(
        verify_current(&current_request(&[("mutation", &by_authority("group"))]))
            .unwrap()
            .outcome,
        Some(Outcome::Order(_))
    ));
    refused(
        &current_request(&[("mutation", &by_authority("organization"))]),
        KeyingVerificationCode::InvalidShape,
        "principal policy external authority is invalid",
    );
    let admin = r#"{"signerUserId":"user-admin","latestAuthority":null}"#;
    assert!(matches!(
        verify_current(&current_request(&[("mutation", admin)]))
            .unwrap()
            .outcome,
        Some(Outcome::Order(_))
    ));
}

#[test]
fn a_current_request_that_is_not_well_formed_is_an_rpc_error() {
    for (field, value, message) in [
        ("expected", "5", "current must be an object"),
        (
            "expected",
            r#"{"head":{},"signature":"x"}"#,
            "expected must be an accepted state's head",
        ),
        ("mutation", "5", "current must be an object"),
        (
            "mutation",
            r#"{"signerUserId":"user-x","latestAuthority":{}}"#,
            "latestAuthority must be a head",
        ),
        ("entry", "5", "current must be an object"),
    ] {
        let request = current_request(&[(field, value)]);
        assert_malformed(&verify_current(&request).unwrap_err(), message);
    }
    // Non-text and ill-formed mutation signers match no admin and refuse as unauthorized.
    for request in [current_request(&[("mutation", r#"{"signerUserId":5}"#)]), {
        let mut req = current_request(&[("mutation", r#"{"signerUserId":"\ufffd"}"#)]);
        req.current
            .as_mut()
            .unwrap()
            .notes
            .push(tearleads_proto::v1::JsValueNote {
                path: vec!["mutation".to_owned(), "signerUserId".to_owned()],
                kind: tearleads_proto::v1::JsValueKind::IllFormedString as i32,
                utf16: 0xd800_u16.to_be_bytes().to_vec(),
            });
        req
    }] {
        let outcome = verify_current(&request).unwrap().outcome;
        match outcome {
            Some(verify_principal_policy_current_response::Outcome::Refusal(refusal)) => {
                assert_verification_refusal(
                    &refusal,
                    KeyingVerificationCode::Unauthorized,
                    "group mutation signer is not an authority admin",
                );
            }
            other => panic!("expected unauthorized refusal, got {other:?}"),
        }
    }
    let heavy = VerifyPrincipalPolicyCurrentRequest {
        payload_ciphertext: Some(vec![0; MAX_KEYING_ARTIFACT_JSON_LENGTH + 1]),
        ..current_request(&[])
    };
    assert_malformed(
        &verify_current(&heavy).unwrap_err(),
        "current carries more payload than a keying request may",
    );
}

/// The request for the whole bundle of the vectors' history of three
/// states, in one run. `fields` replaces or adds fields of the run.
fn bundle_request(
    fields: &[(&str, &str)],
    more: bool,
) -> VerifyPrincipalPolicyBundleHistoryRequest {
    with_arguments(
        "verifyPrincipalPolicyBundleAgainstHistory of the history's whole bundle",
        |args| {
            let bundle = args.get("bundle").unwrap().as_object().unwrap();
            let previous = text(bundle, "previousStates");
            let entries = format!(
                "{},{}]",
                previous.trim_end_matches(']'),
                text(args, "currentEntry")
            );
            let mut held: Vec<(&str, String)> = vec![
                ("principalType", r#""group""#.to_owned()),
                ("principalId", r#""group-1""#.to_owned()),
                ("firstVersion", "1".to_owned()),
                ("entries", entries),
                ("indexFrontier", "[]".to_owned()),
            ];
            for (key, value) in fields {
                held.retain(|(name, _)| name != key);
                held.push((key, (*value).to_owned()));
            }
            let fields: Vec<String> = held
                .iter()
                .map(|(key, value)| format!(r#""{key}":{value}"#))
                .collect();
            VerifyPrincipalPolicyBundleHistoryRequest {
                run: Some(artifact(&format!("{{{}}}", fields.join(",")))),
                more,
            }
        },
    )
}

fn verify_bundle(
    request: &VerifyPrincipalPolicyBundleHistoryRequest,
) -> Result<VerifyPrincipalPolicyBundleHistoryResponse, ErrorResponse> {
    rpc_call(&method("VerifyPrincipalPolicyBundleHistory"), request)
}

#[test]
fn a_bundle_run_is_pending_until_the_last_names_the_historys_root() {
    use verify_principal_policy_bundle_history_response::Outcome;
    let Some(Outcome::Pending(pending)) =
        verify_bundle(&bundle_request(&[], true)).unwrap().outcome
    else {
        panic!("expected a pending run");
    };
    assert_eq!(pending.entries.len(), 3);
    let frontier = pending.frontier;
    assert_eq!(frontier.iter().map(Vec::len).collect::<Vec<_>>(), [32, 32]);
    // The root over those states, named by the last run, accepts the bundle.
    let leaves = AppendPrincipalHistoryIndexRequest {
        frontier,
        leaves: Vec::new(),
        root: true,
    };
    let root = append(&leaves).unwrap().root.unwrap();
    let root: [u8; 32] = root.try_into().unwrap();
    let named = format!(r#""{}""#, hex(&root));
    let Some(Outcome::Value(accepted)) =
        verify_bundle(&bundle_request(&[("expectedRootHash", &named)], false))
            .unwrap()
            .outcome
    else {
        panic!("expected an accepted bundle");
    };
    assert_eq!(accepted.entries.len(), 3);
    // Another root than the states' is refused; a run that is the last
    // must name one, and no other may.
    let other = format!(r#""{}""#, "ab".repeat(32));
    match verify_bundle(&bundle_request(&[("expectedRootHash", &other)], false))
        .unwrap()
        .outcome
    {
        Some(Outcome::Refusal(refusal)) => assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::HashMismatch,
            "principal bundle history differs from verified history",
        ),
        other => panic!("expected a refusal, got {other:?}"),
    }
    match verify_bundle(&bundle_request(&[("firstVersion", "2")], true))
        .unwrap()
        .outcome
    {
        Some(Outcome::Refusal(refusal)) => assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::ObjectMismatch,
            "principal bundle history scope or order differs",
        ),
        other => panic!("expected a refusal, got {other:?}"),
    }
    let malformed = "run must hold a verified history's bundle";
    for (fields, more) in [
        (vec![], false),
        (vec![("expectedRootHash", other.as_str())], true),
        (vec![("expectedRootHash", r#""ab""#)], false),
        (vec![("entries", "5")], true),
        (vec![("indexFrontier", "5")], true),
        (vec![("firstVersion", r#""1""#)], true),
        (vec![("firstVersion", "0")], true),
        (vec![("firstVersion", "1.5")], true),
        (vec![("entries", "[]")], true),
    ] {
        assert_malformed(
            &verify_bundle(&bundle_request(&fields, more)).unwrap_err(),
            malformed,
        );
    }
}
