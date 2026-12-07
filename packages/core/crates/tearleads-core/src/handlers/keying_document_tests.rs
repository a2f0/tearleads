use tearleads_proto::v1::{
    ContentRecordNonceDomainHashRequest, ContentRecordNonceDomainHashResponse, JsValueKind,
    KeyingVerificationCode, content_record_nonce_domain_hash_response::Outcome,
};

use crate::encode_lower_hex;
use crate::handlers::testing::{
    artifact, assert_malformed, assert_verification_refusal, noted_artifact, rpc_call,
};

const METHOD: &str = "tearleads.core.v1.DocumentKeyingService/ContentRecordNonceDomainHash";

/// An artifact the TypeScript accepted, and the digest it gave it.
const ACCEPTED: &str = r#"{"version":1,"organizationId":"organization-1","objectKind":"document","objectId":"document-1","contentKeyEpoch":3,"encryptionSuite":"aes-256-gcm-hkdf-sha256-record-key","contentRecordId":"123e4567-e89b-42d3-a456-426614174000"}"#;
const DIGEST: &str = "3525525510c4eee473e4a72bd25b1842d23731d918fff60185e8d3df36feaf4e";

fn call(
    domain: Option<tearleads_proto::v1::ArtifactJson>,
) -> Result<ContentRecordNonceDomainHashResponse, tearleads_proto::v1::ErrorResponse> {
    rpc_call(METHOD, &ContentRecordNonceDomainHashRequest { domain })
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
    let refused = ACCEPTED.replace(r#""contentKeyEpoch":3"#, r#""contentKeyEpoch":0"#);
    match call(Some(artifact(&refused))).unwrap().outcome {
        Some(Outcome::Refusal(refusal)) => assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::InvalidShape,
            "content record nonce domain.contentKeyEpoch must be a positive integer",
        ),
        other => panic!("expected a refusal, got {other:?}"),
    }
}

#[test]
fn a_noted_value_is_refused_as_the_value_it_was() {
    let stand_in = ACCEPTED.replace(r#""organization-1""#, r#""organization-\ufffd""#);
    // The id the stand-in is of: its last code unit is a lone surrogate.
    let mut id: Vec<u16> = "organization-".encode_utf16().collect();
    id.push(0xd800);
    let noted = noted_artifact(
        &stand_in,
        &["organizationId"],
        JsValueKind::IllFormedString,
        &id,
    );
    match call(Some(noted)).unwrap().outcome {
        Some(Outcome::Refusal(refusal)) => assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::InvalidShape,
            "payload.payload.organizationId must be well-formed Unicode",
        ),
        other => panic!("expected a refusal, got {other:?}"),
    }
}

#[test]
fn a_request_that_is_not_well_formed_is_an_rpc_error() {
    assert_malformed(&call(None).unwrap_err(), "domain is required");
    let unread = call(Some(artifact("{"))).unwrap_err();
    assert!(unread.message.contains("domain is not canonical JSON"));
    let misfit = noted_artifact(ACCEPTED, &["nowhere"], JsValueKind::Undefined, &[]);
    assert_malformed(
        &call(Some(misfit)).unwrap_err(),
        "domain has a note that does not fit its JSON text",
    );
}
