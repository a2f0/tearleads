use tearleads_proto::v1::{
    ContainerAccessStructuralHashRequest, ContainerAccessStructuralHashResponse, JsValueKind,
    KeyingVerificationCode, container_access_structural_hash_response::Outcome,
};

use crate::encode_lower_hex;
use crate::handlers::testing::{
    artifact, assert_malformed, assert_verification_refusal, noted_artifact, rpc_call,
};

const METHOD: &str = "tearleads.core.v1.ContainerKeyingService/ContainerAccessStructuralHash";

/// An artifact the TypeScript accepted, and the digest it gave it.
const ACCEPTED: &str = r#"{"parentContainerId":"container-parent","parentManifestHash":"abababababababababababababababababababababababababababababababab","systemSlot":"sys_v1_A-_z0A-_z0A-_z0A-_z0A-_z0A-_z0A-_z0A-_z0abc","metadataDocumentId":"document-metadata"}"#;
const DIGEST: &str = "14cd9098e943def7c4817d7ff9d896668fb4c46146f68cc8d3f5f5dc3394150c";

fn call(
    structural: Option<tearleads_proto::v1::ArtifactJson>,
) -> Result<ContainerAccessStructuralHashResponse, tearleads_proto::v1::ErrorResponse> {
    rpc_call(METHOD, &ContainerAccessStructuralHashRequest { structural })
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
    let refused = ACCEPTED.replace(r#""sys_v1_A"#, r#""sys_v2_A"#);
    match call(Some(artifact(&refused))).unwrap().outcome {
        Some(Outcome::Refusal(refusal)) => assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::InvalidShape,
            "container system slot is invalid",
        ),
        other => panic!("expected a refusal, got {other:?}"),
    }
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
    match call(Some(noted)).unwrap().outcome {
        Some(Outcome::Refusal(refusal)) => assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::InvalidShape,
            "container access metadata state.metadataDocumentId must be a string",
        ),
        other => panic!("expected a refusal, got {other:?}"),
    }
}

#[test]
fn a_request_that_is_not_well_formed_is_an_rpc_error() {
    assert_malformed(&call(None).unwrap_err(), "structural is required");
    let unread = call(Some(artifact("{"))).unwrap_err();
    assert!(unread.message.contains("structural is not canonical JSON"));
    let misfit = noted_artifact(ACCEPTED, &["nowhere"], JsValueKind::Undefined, &[]);
    assert_malformed(
        &call(Some(misfit)).unwrap_err(),
        "structural has a note that does not fit its JSON text",
    );
}
