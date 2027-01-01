use tearleads_proto::v1::{
    ArtifactJson, DevicePairingCommitmentRequest, DevicePairingCommitmentResponse, ErrorResponse,
    JsValueKind, KeyingRefusal, KeyingVerificationCode,
    device_pairing_commitment_response::Outcome,
};

use crate::encode_lower_hex;
use crate::handlers::testing::{
    artifact, assert_reads_an_artifact, assert_verification_refusal, noted_artifact, rpc_call,
};

const METHOD: &str = "tearleads.core.v1.UserDeviceStateService/DevicePairingCommitment";

/// An artifact the TypeScript accepted, and the digest it gave it.
const ACCEPTED: &str = r#"{"pairingId":"pairing-1","deviceId":"123e4567-e89b-42d3-a456-426614174000","signingPublicKey":"c2lnbmluZw==","encapsulationPublicKey":"ZW5jYXBzdWxhdGlvbg=="}"#;
const DIGEST: &str = "e775a688366223dfc97060a56c0f16198fda37720d9a9b2f0af98776a136c85a";

/// The digest or the refusal the method answers an artifact with.
fn call(pairing: Option<ArtifactJson>) -> Result<Result<Vec<u8>, KeyingRefusal>, ErrorResponse> {
    let response: DevicePairingCommitmentResponse =
        rpc_call(METHOD, &DevicePairingCommitmentRequest { pairing })?;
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
    let refused = ACCEPTED.replace(r#""pairingId":"pairing-1","#, "");
    let refusal = call(Some(artifact(&refused))).unwrap().unwrap_err();
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::InvalidShape,
        "payload.payload.pairingId is undefined",
    );
}

#[test]
fn a_noted_value_is_refused_as_the_value_it_was() {
    let stand_in = ACCEPTED.replace(r#""c2lnbmluZw==""#, "null");
    let noted = noted_artifact(
        &stand_in,
        &["signingPublicKey"],
        JsValueKind::NonFiniteNumber,
        &[],
    );
    let refusal = call(Some(noted)).unwrap().unwrap_err();
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::InvalidShape,
        "payload.payload.signingPublicKey contains a non-finite number",
    );
}

#[test]
fn a_request_that_is_not_well_formed_is_an_rpc_error() {
    assert_reads_an_artifact(call, "pairing", ACCEPTED);
}
