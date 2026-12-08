//! The principal policy history methods, called as a client calls them. Each
//! request is built from the arguments of a vector the TypeScript recorded.

use tearleads_proto::v1::{
    ErrorResponse, KeyingVerificationCode, VerifyPrincipalPolicyHistoryPageRequest,
    VerifyPrincipalPolicyHistoryPageResponse, VerifyPrincipalPolicyHistoryReferencesRequest,
    VerifyPrincipalPolicyHistoryReferencesResponse,
    verify_principal_policy_history_page_response::Outcome,
    verify_principal_policy_history_references_response,
};

use crate::canonical::{CanonicalJson, CanonicalObject, parse_canonical_json};
use crate::handlers::testing::{artifact, assert_malformed, assert_verification_refusal, rpc_call};
use crate::keying::limits::{
    MAX_KEYING_ARTIFACT_JSON_LENGTH, ML_DSA87_PUBLIC_KEY_BYTES, ML_DSA87_SIGNATURE_BYTES,
};

const PAGES: &str = include_str!("../keying/vectors/principal/history_pages.jsonl");
const REFERENCES: &str = include_str!("../keying/vectors/principal/history_references.jsonl");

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

/// The request a history verifier with nothing accepted sends for the first
/// page of a vector, signed by `user-admin`, whose key is 2592 bytes of
/// nine. `fields` replaces or adds fields of the page object.
fn page_request(name: &str, fields: &[(&str, &str)]) -> VerifyPrincipalPolicyHistoryPageRequest {
    with_arguments(PAGES, name, |args| {
        let input = args.get("input").unwrap().as_object().unwrap();
        let pages = args.get("pages").unwrap().as_array().unwrap();
        let page = pages.first().unwrap().as_object().unwrap();
        let signer = page.get("signerPublicKeys").unwrap().as_array().unwrap();
        let signer = signer.first().unwrap().as_object().unwrap();
        let signers = format!(
            r#"[{{"userId":{},"signingKeyFingerprint":{}}}]"#,
            text(signer, "userId"),
            text(signer, "signingKeyFingerprint"),
        );
        let mut held: Vec<(&str, String)> = vec![
            ("principalType", r#""group""#.to_owned()),
            ("principalId", r#""group-1""#.to_owned()),
            ("previous", "null".to_owned()),
            ("latestAuthority", "null".to_owned()),
            ("entries", text(page, "entries")),
            ("signers", signers),
            ("references", "[]".to_owned()),
            ("checkpoint", text(input, "localCheckpoint")),
        ];
        for (key, value) in fields {
            held.retain(|(name, _)| name != key);
            held.push((key, (*value).to_owned()));
        }
        let fields: Vec<String> = held
            .iter()
            .map(|(key, value)| format!(r#""{key}":{value}"#))
            .collect();
        VerifyPrincipalPolicyHistoryPageRequest {
            page: Some(artifact(&format!("{{{}}}", fields.join(",")))),
            signer_public_keys: vec![vec![9; ML_DSA87_PUBLIC_KEY_BYTES]],
            more: false,
        }
    })
}

const INDEXED: &[(&str, &str)] = &[("indexFrontier", "[]")];

/// Three states of one admin, each signed.
fn three_states(fields: &[(&str, &str)]) -> VerifyPrincipalPolicyHistoryPageRequest {
    page_request(
        "appendPrincipalPolicyHistory of a checkpoint that is null",
        fields,
    )
}

fn verify(
    request: &VerifyPrincipalPolicyHistoryPageRequest,
) -> Result<VerifyPrincipalPolicyHistoryPageResponse, ErrorResponse> {
    rpc_call(&method("VerifyPrincipalPolicyHistoryPage"), request)
}

#[test]
fn an_accepted_page_is_answered_with_its_signatures_its_walk_and_its_index() {
    let response = verify(&three_states(INDEXED)).unwrap();
    assert_eq!(response.obligations.len(), 3);
    for obligation in &response.obligations {
        assert_eq!(obligation.signature.len(), ML_DSA87_SIGNATURE_BYTES);
        assert_eq!(obligation.public_key, vec![9; ML_DSA87_PUBLIC_KEY_BYTES]);
    }
    let Some(Outcome::Value(accepted)) = response.outcome else {
        panic!("expected an accepted page, got {:?}", response.outcome);
    };
    let run = accepted.run.unwrap();
    assert_eq!(run.entries.len(), 3);
    assert_eq!(run.latest_authority_entry, None);
    // Each state is signed by the admin its own or the last projection names.
    assert_eq!(run.signer_bundles, vec!["ab".repeat(32); 3]);
    let index = accepted.index.unwrap();
    // Three leaves: a subtree of one at the first level and of two above it.
    let levels: Vec<usize> = index.frontier.iter().map(Vec::len).collect();
    assert_eq!(levels, [32, 32]);
    // The node over the first two leaves, and the root over it and the third.
    assert_eq!(index.nodes.len(), 2 * 96);
    assert_eq!(index.root.as_deref(), index.nodes.get(96..128));
}

#[test]
fn a_run_another_follows_is_pending_and_has_no_root() {
    let request = VerifyPrincipalPolicyHistoryPageRequest {
        more: true,
        ..three_states(INDEXED)
    };
    let response = verify(&request).unwrap();
    assert_eq!(response.obligations.len(), 3);
    let Some(Outcome::Pending(accepted)) = response.outcome else {
        panic!("expected a pending run, got {:?}", response.outcome);
    };
    let index = accepted.index.unwrap();
    assert_eq!(index.root, None);
    assert_eq!(index.nodes.len(), 96);
}

#[test]
fn a_caller_that_keeps_no_index_is_answered_without_one() {
    let response = verify(&three_states(&[])).unwrap();
    let Some(Outcome::Value(accepted)) = response.outcome else {
        panic!("expected an accepted page, got {:?}", response.outcome);
    };
    assert!(accepted.index.is_none());
    assert_eq!(accepted.run.unwrap().entries.len(), 3);
}

#[test]
fn a_page_refused_for_an_entry_names_no_signature_and_walks_nothing() {
    let request = page_request(
        "appendPrincipalPolicyHistory of a checkpoint with another hash ahead of a state changed after it was hashed",
        INDEXED,
    );
    let response = verify(&request).unwrap();
    assert_eq!(response.obligations.len(), 0);
    match response.outcome {
        Some(Outcome::Refusal(refusal)) => assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::HashMismatch,
            "principal policy state hash does not match signed state",
        ),
        other => panic!("expected a refusal, got {other:?}"),
    }
}

#[test]
fn a_state_with_no_signature_holds_the_run_back_with_no_obligation() {
    let request = page_request(
        "appendPrincipalPolicyHistory of a state with no signature ahead of a checkpoint with another hash",
        INDEXED,
    );
    let response = verify(&request).unwrap();
    assert_eq!(response.obligations.len(), 0);
    let Some(Outcome::Unsigned(held)) = response.outcome else {
        panic!("expected an unsigned run, got {:?}", response.outcome);
    };
    assert_verification_refusal(
        &held.refusal.unwrap(),
        KeyingVerificationCode::SignatureMismatch,
        "principal policy state signature verification failed",
    );
    assert_eq!(held.run.unwrap().entries.len(), 3);
}

#[test]
fn a_checkpoint_conflict_holds_the_run_back_behind_its_signatures() {
    let request = page_request(
        "appendPrincipalPolicyHistory of a checkpoint at the second state with another hash",
        INDEXED,
    );
    let response = verify(&request).unwrap();
    assert_eq!(response.obligations.len(), 3);
    let Some(Outcome::AfterSignatures(held)) = response.outcome else {
        panic!("expected a run held back, got {:?}", response.outcome);
    };
    assert_verification_refusal(
        &held.refusal.unwrap(),
        KeyingVerificationCode::Equivocation,
        "principal history conflicts with the local checkpoint",
    );
    assert_eq!(held.run.unwrap().signer_bundles.len(), 3);
}

fn with_page(json: &str) -> VerifyPrincipalPolicyHistoryPageRequest {
    VerifyPrincipalPolicyHistoryPageRequest {
        page: Some(artifact(json)),
        ..three_states(&[])
    }
}

#[test]
fn a_page_request_that_is_not_well_formed_is_an_rpc_error() {
    let request = three_states(INDEXED);
    let missing = VerifyPrincipalPolicyHistoryPageRequest {
        page: None,
        ..request.clone()
    };
    assert_malformed(&verify(&missing).unwrap_err(), "page is required");
    assert_malformed(
        &verify(&with_page("[]")).unwrap_err(),
        "page must be an object",
    );
    let key = vec![9; ML_DSA87_PUBLIC_KEY_BYTES];
    let heavy = VerifyPrincipalPolicyHistoryPageRequest {
        signer_public_keys: vec![
            key;
            MAX_KEYING_ARTIFACT_JSON_LENGTH / ML_DSA87_PUBLIC_KEY_BYTES + 1
        ],
        ..request
    };
    assert_malformed(
        &verify(&heavy).unwrap_err(),
        "page carries more keys than a keying request may",
    );
    for (field, value, message) in [
        (
            "indexFrontier",
            r#"["ab"]"#,
            "indexFrontier must hold a hash or null at each level",
        ),
        (
            "indexFrontier",
            "{}",
            "indexFrontier must hold a hash or null at each level",
        ),
        ("references", "{}", "references must be an array"),
        ("references", "[5]", "a reference must be a head"),
        ("references", "[{}]", "a reference must be a head"),
        (
            "references",
            r#"[{"principalType":"group","principalId":"group-1","version":"2","keyEpoch":1,"stateHash":"ab","keyFingerprint":"cd"}]"#,
            "a reference must be a head",
        ),
        ("checkpoint", "{}", "checkpoint must be a checkpoint"),
        (
            "checkpoint",
            r#"{"version":"2","stateHash":"ab"}"#,
            "checkpoint must be a checkpoint",
        ),
        ("previous", "{}", "previous must be an accepted entry"),
        ("latestAuthority", "{}", "latestAuthority must be a head"),
        ("checkpoint", "5", "checkpoint must be a checkpoint"),
        ("entries", "[]", "a run of a page holds an entry"),
    ] {
        let request = three_states(&[(field, value)]);
        assert_malformed(&verify(&request).unwrap_err(), message);
    }
    let long = format!("[{}0]", "0,".repeat(128));
    assert_malformed(
        &verify(&three_states(&[("entries", &long)])).unwrap_err(),
        "a run holds more entries than a page may",
    );
}

fn references_request(name: &str, root: &str) -> VerifyPrincipalPolicyHistoryReferencesRequest {
    with_arguments(REFERENCES, name, |args| {
        VerifyPrincipalPolicyHistoryReferencesRequest {
            selection: Some(artifact(&format!(
                r#"{{"indexRootHash":"{root}","treeSize":5,"items":{}}}"#,
                text(args, "references"),
            ))),
        }
    })
}

fn select(
    request: &VerifyPrincipalPolicyHistoryReferencesRequest,
) -> Result<VerifyPrincipalPolicyHistoryReferencesResponse, ErrorResponse> {
    rpc_call(&method("VerifyPrincipalPolicyHistoryReferences"), request)
}

/// The index root the reference vectors' history of five states has.
fn recorded_root() -> String {
    let line = REFERENCES
        .lines()
        .find(|line| {
            line.contains(r#""name":"verifyPrincipalPolicyHistoryReferences of no references""#)
        })
        .unwrap();
    let parsed = parse_canonical_json(line).unwrap();
    let answer = parsed
        .as_object()
        .unwrap()
        .get("ok")
        .unwrap()
        .as_str()
        .unwrap()
        .to_owned();
    let answer = parse_canonical_json(&answer).unwrap();
    let root = answer.as_object().unwrap().get("indexRootHash").unwrap();
    root.as_str().unwrap().to_owned()
}

#[test]
fn a_selection_is_answered_with_where_each_entrys_members_stand() {
    use verify_principal_policy_history_references_response::Outcome;
    let root = recorded_root();
    let request = references_request(
        "verifyPrincipalPolicyHistoryReferences of references to two states",
        &root,
    );
    match select(&request).unwrap().outcome {
        // The fourth state and the second: three members given as user-b,
        // user-admin, user-a, and two given as user-b, user-admin.
        Some(Outcome::Value(verified)) => {
            let orders: Vec<&[u32]> = verified
                .entries
                .iter()
                .map(|order| order.projection.as_slice())
                .collect();
            assert_eq!(orders, [&[2, 1, 0][..], &[1, 0][..]]);
        }
        other => panic!("expected a selection, got {other:?}"),
    }
    // The same selection against another root is refused.
    let other = references_request(
        "verifyPrincipalPolicyHistoryReferences of references to two states",
        &"ab".repeat(32),
    );
    match select(&other).unwrap().outcome {
        Some(Outcome::Refusal(refusal)) => assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::HashMismatch,
            "transparency inclusion proof root does not match tree head",
        ),
        other => panic!("expected a refusal, got {other:?}"),
    }
}

#[test]
fn a_selection_request_that_is_not_well_formed_is_an_rpc_error() {
    let request = |json: &str| VerifyPrincipalPolicyHistoryReferencesRequest {
        selection: Some(artifact(json)),
    };
    let none = VerifyPrincipalPolicyHistoryReferencesRequest { selection: None };
    assert_malformed(&select(&none).unwrap_err(), "selection is required");
    assert_malformed(
        &select(&request("[]")).unwrap_err(),
        "selection must be an object",
    );
    let root = "ab".repeat(32);
    for json in [
        format!(r#"{{"indexRootHash":"{root}","treeSize":5}}"#),
        format!(r#"{{"indexRootHash":"{root}","treeSize":"5","items":[]}}"#),
        r#"{"indexRootHash":"ab","treeSize":5,"items":[]}"#.to_owned(),
    ] {
        assert_malformed(
            &select(&request(&json)).unwrap_err(),
            "a selection is from a verified history",
        );
    }
    assert_malformed(
        &select(&request(&format!(
            r#"{{"indexRootHash":"{root}","treeSize":5.5,"items":[]}}"#
        )))
        .unwrap_err(),
        "treeSize must be a history's version",
    );
    for items in ["[5]", r#"[{"reference":{},"entry":null,"proof":null}]"#] {
        assert_malformed(
            &select(&request(&format!(
                r#"{{"indexRootHash":"{root}","treeSize":5,"items":{items}}}"#
            )))
            .unwrap_err(),
            "an item must hold a reference, an entry, and a proof",
        );
    }
}
