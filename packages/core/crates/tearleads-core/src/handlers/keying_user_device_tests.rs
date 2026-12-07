use tearleads_proto::v1::{
    DevicePairingCommitmentRequest, DevicePairingCommitmentResponse, JsValueKind,
    KeyingVerificationCode, device_pairing_commitment_response::Outcome,
};

use crate::encode_lower_hex;
use crate::handlers::testing::{
    artifact, assert_malformed, assert_verification_refusal, noted_artifact, rpc_call,
};

const METHOD: &str = "tearleads.core.v1.UserDeviceStateService/DevicePairingCommitment";

/// An artifact the TypeScript accepted, and the digest it gave it.
const ACCEPTED: &str = r#"{"pairingId":"pairing-1","deviceId":"123e4567-e89b-42d3-a456-426614174000","signingPublicKey":"c2lnbmluZw==","encapsulationPublicKey":"ZW5jYXBzdWxhdGlvbg=="}"#;
const DIGEST: &str = "e775a688366223dfc97060a56c0f16198fda37720d9a9b2f0af98776a136c85a";

fn call(
    pairing: Option<tearleads_proto::v1::ArtifactJson>,
) -> Result<DevicePairingCommitmentResponse, tearleads_proto::v1::ErrorResponse> {
    rpc_call(METHOD, &DevicePairingCommitmentRequest { pairing })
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
    let refused = ACCEPTED.replace(r#""pairingId":"pairing-1","#, "");
    match call(Some(artifact(&refused))).unwrap().outcome {
        Some(Outcome::Refusal(refusal)) => assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::InvalidShape,
            "payload.payload.pairingId is undefined",
        ),
        other => panic!("expected a refusal, got {other:?}"),
    }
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
    match call(Some(noted)).unwrap().outcome {
        Some(Outcome::Refusal(refusal)) => assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::InvalidShape,
            "payload.payload.signingPublicKey contains a non-finite number",
        ),
        other => panic!("expected a refusal, got {other:?}"),
    }
}

#[test]
fn a_request_that_is_not_well_formed_is_an_rpc_error() {
    assert_malformed(&call(None).unwrap_err(), "pairing is required");
    let unread = call(Some(artifact("{"))).unwrap_err();
    assert!(unread.message.contains("pairing is not canonical JSON"));
    let misfit = noted_artifact(ACCEPTED, &["nowhere"], JsValueKind::Undefined, &[]);
    assert_malformed(
        &call(Some(misfit)).unwrap_err(),
        "pairing has a note that does not fit its JSON text",
    );
}
