use tearleads_proto::v1::{
    ArtifactJson, ErrorResponse, JsValueKind, KeyingRefusal, KeyingVerificationCode,
    PrincipalHistoryIndexLeafRequest, PrincipalHistoryIndexLeafResponse,
    principal_history_index_leaf_response::Outcome,
};

use crate::encode_lower_hex;
use crate::handlers::testing::{
    artifact, assert_reads_an_artifact, assert_verification_refusal, noted_artifact, rpc_call,
};

const METHOD: &str = "tearleads.core.v1.PrincipalKeyingService/PrincipalHistoryIndexLeaf";

/// An artifact the TypeScript accepted, and the digest it gave it.
const ACCEPTED: &str = r#"{"principalType":"group","principalId":"group-1","version":7,"keyEpoch":2,"keyFingerprint":"abababababababababababababababababababababababababababababababab","stateHash":"cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd","signature":"c2lnbmF0dXJl"}"#;
const DIGEST: &str = "745f5076aae5e66034268bdd7b306492321c1da9d3918cf31fe3567ffc6659d1";

/// The digest or the refusal the method answers an artifact with.
fn call(state: Option<ArtifactJson>) -> Result<Result<Vec<u8>, KeyingRefusal>, ErrorResponse> {
    let response: PrincipalHistoryIndexLeafResponse =
        rpc_call(METHOD, &PrincipalHistoryIndexLeafRequest { state })?;
    Ok(match response.outcome.unwrap() {
        Outcome::Digest(digest) => Ok(digest),
        Outcome::Refusal(refusal) => Err(refusal),
    })
}

#[test]
fn an_accepted_artifact_is_answered_with_its_digest() {
    let digest = call(Some(artifact(ACCEPTED))).unwrap().unwrap();
    assert_eq!(encode_lower_hex(&digest), DIGEST);
}

#[test]
fn a_refused_artifact_is_answered_with_its_refusal_and_not_an_rpc_error() {
    let refused = ACCEPTED.replace(r#""principalId":"group-1","#, "");
    let refusal = call(Some(artifact(&refused))).unwrap().unwrap_err();
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::InvalidShape,
        "payload.payload.principalId is undefined",
    );
}

#[test]
fn a_noted_value_is_refused_as_the_value_it_was() {
    let stand_in = ACCEPTED.replace(r#""version":7"#, r#""version":0"#);
    let noted = noted_artifact(&stand_in, &["version"], JsValueKind::NegativeZero, &[]);
    let refusal = call(Some(noted)).unwrap().unwrap_err();
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::InvalidShape,
        "payload.payload.version contains negative zero",
    );
}

#[test]
fn a_request_that_is_not_well_formed_is_an_rpc_error() {
    assert_reads_an_artifact(call, "state", ACCEPTED);
}
