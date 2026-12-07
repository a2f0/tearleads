//! The RPCs principal states and organization requests are verified through.

use tearleads_proto::v1::{
    ErrorResponse, KeyingErrorKind, KeyingVerificationCode, NormalizePrincipalStateRequest,
    NormalizePrincipalStateResponse, OrganizationLeaveRequestFrameRequest,
    OrganizationLeaveRequestFrameResponse, OrganizationReplacementFrameRequest,
    OrganizationReplacementFrameResponse, PrincipalPolicyValidationCode, PrincipalStateHashRequest,
    PrincipalStateHashResponse, VerifyOrganizationReplacementRequest,
    VerifyOrganizationReplacementResponse, VerifySignedPrincipalStateRequest,
    VerifySignedPrincipalStateResponse, normalize_principal_state_response,
    organization_leave_request_frame_response, organization_replacement_frame_response,
    principal_state_hash_response, verify_organization_replacement_response,
    verify_signed_principal_state_response,
};

use crate::handlers::testing::{artifact, assert_malformed, assert_verification_refusal, rpc_call};
use crate::hash::sha256_bytes;
use crate::keying::limits::{ML_DSA87_PUBLIC_KEY_BYTES, ML_DSA87_SIGNATURE_BYTES};

fn method(name: &str) -> String {
    format!("tearleads.core.v1.PrincipalKeyingService/{name}")
}

/// A principal state every check accepts, and a signature of the right size
/// in canonical base64 for it.
fn state(signature: Option<&str>) -> String {
    let key = format!("{}Bwc=", "BwcH".repeat(522));
    let signature = signature.map_or_else(String::new, |signature| {
        format!(r#","signature":"{signature}""#)
    });
    format!(
        r#"{{"principalType":"group","principalId":"group-1","version":7,"prevStateHash":null,"keyEpoch":2,"encapsulationPublicKey":"{key}","keyFingerprint":"68d3e3e79eb4fe0284e6850a7d9580908b4ced5ef8b2cb05d47d84712a8c5e1e","membershipMode":"projection","membershipRoot":"m","memberEnvelopesRoot":"e","projectionRoot":"p","grantRoot":"g","payloadCiphertextHash":"c","memberCount":2,"grantCount":1,"externalAuthority":null,"signedAt":"2026-04-07T12:00:00.000Z","signerDeviceId":"root","signerUserId":"user-1","signerUserKeyFingerprint":"f"{signature}}}"#
    )
}

/// 4627 zero bytes in canonical base64: 1542 groups of three and one byte.
fn signature() -> String {
    assert_eq!(ML_DSA87_SIGNATURE_BYTES, 1542 * 3 + 1);
    format!("{}AA==", "AAAA".repeat(1542))
}

fn frame_of(state: &str) -> Vec<u8> {
    use normalize_principal_state_response::Outcome;
    let response: NormalizePrincipalStateResponse = rpc_call(
        &method("NormalizePrincipalState"),
        &NormalizePrincipalStateRequest {
            state: Some(artifact(state)),
        },
    )
    .unwrap();
    match response.outcome {
        Some(Outcome::Frame(frame)) => frame,
        other => panic!("expected a frame, got {other:?}"),
    }
}

#[test]
fn a_state_is_answered_with_its_frame_and_the_hash_of_it() {
    use principal_state_hash_response::Outcome;
    let frame = frame_of(&state(None));
    assert!(frame.starts_with(br#"{"domain":"tearleads.principal-state","principalType":"group""#));
    let response: PrincipalStateHashResponse = rpc_call(
        &method("PrincipalStateHash"),
        &PrincipalStateHashRequest {
            state: Some(artifact(&state(None))),
        },
    )
    .unwrap();
    match response.outcome {
        Some(Outcome::Digest(digest)) => assert_eq!(digest, sha256_bytes(&frame)),
        other => panic!("expected a digest, got {other:?}"),
    }
}

#[test]
fn a_refused_state_is_answered_with_the_error_its_typescript_threw() {
    use normalize_principal_state_response::Outcome;
    let call = |state: &str| -> NormalizePrincipalStateResponse {
        rpc_call(
            &method("NormalizePrincipalState"),
            &NormalizePrincipalStateRequest {
                state: Some(artifact(state)),
            },
        )
        .unwrap()
    };
    let Some(Outcome::Refusal(plain)) =
        call(&state(None).replace(r#""version":7"#, r#""version":0"#)).outcome
    else {
        panic!("expected a refusal");
    };
    assert_eq!(plain.kind, i32::from(KeyingErrorKind::Error));
    assert_eq!((plain.code, plain.policy_code), (0, 0));
    assert_eq!(
        plain.message,
        "Principal state version must be a positive safe integer"
    );

    let Some(Outcome::Refusal(policy)) = call(&state(None).replace("BwcHBwcH", "BwcH")).outcome
    else {
        panic!("expected a refusal");
    };
    assert_eq!(
        policy.kind,
        i32::from(KeyingErrorKind::PrincipalPolicyValidation)
    );
    assert_eq!(
        policy.policy_code,
        i32::from(PrincipalPolicyValidationCode::InvalidArtifact)
    );
    assert_eq!(
        policy.message,
        "Principal state encapsulationPublicKey must contain exactly 1568 bytes"
    );

    let unread: Result<NormalizePrincipalStateResponse, ErrorResponse> = rpc_call(
        &method("NormalizePrincipalState"),
        &NormalizePrincipalStateRequest { state: None },
    );
    assert_malformed(&unread.unwrap_err(), "state is required");
}

fn verify(state: &str, public_key: &[u8]) -> VerifySignedPrincipalStateResponse {
    rpc_call(
        &method("VerifySignedPrincipalState"),
        &VerifySignedPrincipalStateRequest {
            state: Some(artifact(state)),
            public_key: public_key.to_vec(),
        },
    )
    .unwrap()
}

#[test]
fn a_signed_state_is_answered_with_the_signature_left_to_check() {
    use verify_signed_principal_state_response::Outcome;
    let public_key = vec![9; ML_DSA87_PUBLIC_KEY_BYTES];
    let response = verify(&state(Some(&signature())), &public_key);
    let frame = frame_of(&state(None));
    assert_eq!(response.outcome, Some(Outcome::Value(frame.clone())));
    let [obligation] = response.obligations.as_slice() else {
        panic!(
            "expected one obligation, got {}",
            response.obligations.len()
        );
    };
    assert_eq!(obligation.signature, vec![0; ML_DSA87_SIGNATURE_BYTES]);
    assert_eq!(obligation.message, frame);
    assert_eq!(obligation.public_key, public_key);
    assert_verification_refusal(
        obligation.failure.as_ref().unwrap(),
        KeyingVerificationCode::SignatureMismatch,
        "Principal state signature verification failed",
    );
}

#[test]
fn a_state_refused_before_its_signature_names_no_signature() {
    use verify_signed_principal_state_response::Outcome;
    let public_key = vec![9; ML_DSA87_PUBLIC_KEY_BYTES];
    for (state, code, message) in [
        (
            state(Some(&signature())).replace(r#""version":7"#, r#""version":0"#),
            KeyingVerificationCode::InvalidShape,
            "Principal state version must be a positive safe integer",
        ),
        (
            state(Some(&signature())).replace("BwcHBwcH", "BwcH"),
            KeyingVerificationCode::InvalidShape,
            "Principal state encapsulationPublicKey must contain exactly 1568 bytes",
        ),
        (
            state(None),
            KeyingVerificationCode::SignatureMismatch,
            "Principal state signature verification failed",
        ),
        (
            state(Some("AAAA")),
            KeyingVerificationCode::SignatureMismatch,
            "Principal state signature verification failed",
        ),
    ] {
        let response = verify(&state, &public_key);
        assert_eq!(response.obligations.len(), 0, "{message}");
        match response.outcome {
            Some(Outcome::Refusal(refusal)) => {
                assert_verification_refusal(&refusal, code, message);
            }
            other => panic!("expected a refusal, got {other:?}"),
        }
    }
}

const REPLACEMENT: &str = r#"{"replacesOrganizationId":"o-1","organizationId":"o-2","rootContainerId":"c","userId":"u","organizationStateHash":"h1","adminGroupId":"g1","adminGroupStateHash":"h2","memberGroupId":"g2","memberGroupStateHash":"h3","rootManifestHash":"h4","rootMetadataDocumentId":"d","signerDeviceId":"root","signerKeyFingerprint":"f""#;

fn replacement_frame(payload: &str) -> OrganizationReplacementFrameResponse {
    rpc_call(
        &method("OrganizationReplacementFrame"),
        &OrganizationReplacementFrameRequest {
            payload: Some(artifact(payload)),
        },
    )
    .unwrap()
}

#[test]
fn an_organization_request_is_answered_with_its_canonical_frame() {
    use organization_leave_request_frame_response::Outcome as Leave;
    use organization_replacement_frame_response::Outcome as Replacement;
    let Some(Replacement::Frame(frame)) = replacement_frame(&format!("{REPLACEMENT}}}")).outcome
    else {
        panic!("expected a frame");
    };
    assert_eq!(
        String::from_utf8(frame).unwrap(),
        r#"{"adminGroupId":"g1","adminGroupStateHash":"h2","domain":"tearleads.organization-replacement.v2","memberGroupId":"g2","memberGroupStateHash":"h3","organizationId":"o-2","organizationStateHash":"h1","replacesOrganizationId":"o-1","rootContainerId":"c","rootManifestHash":"h4","rootMetadataDocumentId":"d","signerDeviceId":"root","signerKeyFingerprint":"f","userId":"u"}"#
    );
    let Some(Replacement::Refusal(refusal)) = replacement_frame("null").outcome else {
        panic!("expected a refusal");
    };
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::InvalidShape,
        "payload.replacesOrganizationId is undefined",
    );

    let leave = |payload: &str| -> OrganizationLeaveRequestFrameResponse {
        rpc_call(
            &method("OrganizationLeaveRequestFrame"),
            &OrganizationLeaveRequestFrameRequest {
                payload: Some(artifact(payload)),
            },
        )
        .unwrap()
    };
    let request = r#"{"userId":"u","organizationId":"o","requestedAt":"t","signerDeviceId":"root","signerKeyFingerprint":"f","membersHead":{"version":3,"principalId":"g","keyEpoch":2,"stateHash":"h","keyFingerprint":"k"}}"#;
    let Some(Leave::Frame(frame)) = leave(request).outcome else {
        panic!("expected a frame");
    };
    assert_eq!(
        String::from_utf8(frame).unwrap(),
        r#"{"domain":"tearleads.organization-leave-request.v3","membersHead":{"keyEpoch":2,"keyFingerprint":"k","principalId":"g","stateHash":"h","version":3},"organizationId":"o","requestedAt":"t","signerDeviceId":"root","signerKeyFingerprint":"f","userId":"u"}"#
    );
    for not_a_request in ["null", r#"{"membersHead":null}"#, "7"] {
        let Some(Leave::Refusal(refusal)) = leave(not_a_request).outcome else {
            panic!("expected a refusal");
        };
        assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::InvalidShape,
            "payload.membersHead.keyEpoch is undefined",
        );
    }
}

#[test]
fn a_replacement_is_answered_with_its_signature_and_what_follows_it() {
    use organization_replacement_frame_response::Outcome as Frame;
    use verify_organization_replacement_response::Outcome;
    let public_key = vec![9; ML_DSA87_PUBLIC_KEY_BYTES];
    let call = |authorization: &str| -> VerifyOrganizationReplacementResponse {
        rpc_call(
            &method("VerifyOrganizationReplacement"),
            &VerifyOrganizationReplacementRequest {
                authorization: Some(artifact(authorization)),
                public_key: public_key.clone(),
            },
        )
        .unwrap()
    };
    let signed = format!(r#"{REPLACEMENT},"signature":"{}"}}"#, signature());
    let accepted = call(&signed);
    assert!(matches!(accepted.outcome, Some(Outcome::Value(_))));
    let [obligation] = accepted.obligations.as_slice() else {
        panic!("expected one obligation");
    };
    let Some(Frame::Frame(frame)) = replacement_frame(&signed).outcome else {
        panic!("expected a frame");
    };
    assert_eq!(obligation.message, frame);
    assert_eq!(obligation.public_key, public_key);
    assert_verification_refusal(
        obligation.failure.as_ref().unwrap(),
        KeyingVerificationCode::SignatureMismatch,
        "Organization replacement signature is invalid",
    );

    // What is refused behind the signature travels with it.
    let own = call(&signed.replace(r#""organizationId":"o-2""#, r#""organizationId":"o-1""#));
    assert_eq!(own.obligations.len(), 1);
    let Some(Outcome::Refusal(refusal)) = own.outcome else {
        panic!("expected a refusal");
    };
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::ObjectMismatch,
        "Organization replacement does not name a fresh destination",
    );

    // What is refused ahead of it names no signature.
    let unsigned = call(&format!(r#"{REPLACEMENT},"signature":"AAAA"}}"#));
    assert_eq!(unsigned.obligations.len(), 0);
    let Some(Outcome::Refusal(refusal)) = unsigned.outcome else {
        panic!("expected a refusal");
    };
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::SignatureMismatch,
        "Organization replacement signature is invalid",
    );
    // An authorization the schema would not have passed is refused, and its
    // ids are never compared as anything but strings.
    for malformed in [
        "null".to_owned(),
        signed
            .replace(r#""organizationId":"o-2""#, r#""organizationId":null"#)
            .replace(
                r#""replacesOrganizationId":"o-1""#,
                r#""replacesOrganizationId":null"#,
            ),
        signed.replace(r#""organizationId":"o-2","#, ""),
    ] {
        let response = call(&malformed);
        assert_eq!(response.obligations.len(), 0);
        let Some(Outcome::Refusal(refusal)) = response.outcome else {
            panic!("expected a refusal");
        };
        assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::ObjectMismatch,
            "Organization replacement authorization is missing or malformed",
        );
    }
}
