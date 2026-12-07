use tearleads_proto::v1::{
    JsValueKind, KeyingVerificationCode, PrincipalHistoryIndexLeafRequest,
    PrincipalHistoryIndexLeafResponse, principal_history_index_leaf_response::Outcome,
};

use crate::encode_lower_hex;
use crate::handlers::testing::{
    artifact, assert_malformed, assert_verification_refusal, noted_artifact, rpc_call,
};

const METHOD: &str = "tearleads.core.v1.PrincipalKeyingService/PrincipalHistoryIndexLeaf";

/// An artifact the TypeScript accepted, and the digest it gave it.
const ACCEPTED: &str = r#"{"principalType":"group","principalId":"group-1","version":7,"keyEpoch":2,"keyFingerprint":"abababababababababababababababababababababababababababababababab","stateHash":"cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd","signature":"c2lnbmF0dXJl"}"#;
const DIGEST: &str = "745f5076aae5e66034268bdd7b306492321c1da9d3918cf31fe3567ffc6659d1";

fn call(
    state: Option<tearleads_proto::v1::ArtifactJson>,
) -> Result<PrincipalHistoryIndexLeafResponse, tearleads_proto::v1::ErrorResponse> {
    rpc_call(METHOD, &PrincipalHistoryIndexLeafRequest { state })
}

#[test]
fn an_accepted_artifact_is_answered_with_its_digest() {
    match call(Some(artifact(ACCEPTED))).unwrap().outcome {
        Some(Outcome::Digest(digest)) => assert_eq!(encode_lower_hex(&digest), DIGEST),
        other => panic!("expected a digest, got {other:?}"),
    }
}

#[test]
fn a_refused_artifact_is_answered_with_its_refusal_and_not_an_rpc_error() {
    let refused = ACCEPTED.replace(r#""principalId":"group-1","#, "");
    match call(Some(artifact(&refused))).unwrap().outcome {
        Some(Outcome::Refusal(refusal)) => assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::InvalidShape,
            "payload.payload.principalId is undefined",
        ),
        other => panic!("expected a refusal, got {other:?}"),
    }
}

#[test]
fn a_noted_value_is_refused_as_the_value_it_was() {
    let stand_in = ACCEPTED.replace(r#""version":7"#, r#""version":0"#);
    let noted = noted_artifact(&stand_in, &["version"], JsValueKind::NegativeZero, &[]);
    match call(Some(noted)).unwrap().outcome {
        Some(Outcome::Refusal(refusal)) => assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::InvalidShape,
            "payload.payload.version contains negative zero",
        ),
        other => panic!("expected a refusal, got {other:?}"),
    }
}

#[test]
fn a_request_that_is_not_well_formed_is_an_rpc_error() {
    assert_malformed(&call(None).unwrap_err(), "state is required");
    let unread = call(Some(artifact("{"))).unwrap_err();
    assert!(unread.message.contains("state is not canonical JSON"));
    let misfit = noted_artifact(ACCEPTED, &["nowhere"], JsValueKind::Undefined, &[]);
    assert_malformed(
        &call(Some(misfit)).unwrap_err(),
        "state has a note that does not fit its JSON text",
    );
}
