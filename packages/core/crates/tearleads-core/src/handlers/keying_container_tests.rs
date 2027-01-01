use tearleads_proto::v1::{
    ArtifactJson, ContainerAccessStructuralHashRequest, ContainerAccessStructuralHashResponse,
    ErrorResponse, JsValueKind, KeyingRefusal, KeyingVerificationCode,
    container_access_structural_hash_response::Outcome,
};

use crate::encode_lower_hex;
use crate::handlers::testing::{
    artifact, assert_reads_an_artifact, assert_verification_refusal, noted_artifact, rpc_call,
};

const METHOD: &str = "tearleads.core.v1.ContainerKeyingService/ContainerAccessStructuralHash";

/// An artifact the TypeScript accepted, and the digest it gave it.
const ACCEPTED: &str = r#"{"parentContainerId":"container-parent","parentManifestHash":"abababababababababababababababababababababababababababababababab","systemSlot":"sys_v1_A-_z0A-_z0A-_z0A-_z0A-_z0A-_z0A-_z0A-_z0abc","metadataDocumentId":"document-metadata"}"#;
const DIGEST: &str = "14cd9098e943def7c4817d7ff9d896668fb4c46146f68cc8d3f5f5dc3394150c";

/// The digest or the refusal the method answers an artifact with.
fn call(structural: Option<ArtifactJson>) -> Result<Result<Vec<u8>, KeyingRefusal>, ErrorResponse> {
    let response: ContainerAccessStructuralHashResponse =
        rpc_call(METHOD, &ContainerAccessStructuralHashRequest { structural })?;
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
    let refused = ACCEPTED.replace(r#""sys_v1_A"#, r#""sys_v2_A"#);
    let refusal = call(Some(artifact(&refused))).unwrap().unwrap_err();
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::InvalidShape,
        "container system slot is invalid",
    );
}

#[test]
fn a_noted_value_is_refused_as_the_value_it_was() {
    let stand_in = ACCEPTED.replace(r#""document-metadata""#, "null");
    let noted = noted_artifact(
        &stand_in,
        &["metadataDocumentId"],
        JsValueKind::Undefined,
        &[],
    );
    let refusal = call(Some(noted)).unwrap().unwrap_err();
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::InvalidShape,
        "container access metadata state.metadataDocumentId must be a string",
    );
}

#[test]
fn a_request_that_is_not_well_formed_is_an_rpc_error() {
    assert_reads_an_artifact(call, "structural", ACCEPTED);
}
