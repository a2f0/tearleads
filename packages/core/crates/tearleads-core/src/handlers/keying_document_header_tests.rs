//! What the vectors cannot hold of the write header methods: how a request
//! is bounded, and which answer each kind of request gets.

use tearleads_proto::v1::{
    ContentRecordNonceDomainHashRequest, ContentRecordNonceDomainHashResponse, ErrorResponse,
    KeyingVerificationCode, ReadWriteHeaderRequest, ReadWriteHeaderResponse,
    VerifyWriteHeaderRequest, VerifyWriteHeaderResponse, content_record_nonce_domain_hash_response,
    read_write_header_response, verify_write_header_response,
};

use crate::encode_lower_hex;
use crate::handlers::testing::{artifact, assert_malformed, assert_verification_refusal, rpc_call};
use crate::hash::sha256_bytes;
use crate::keying::limits::MAX_KEYING_ARTIFACT_JSON_BYTES;

const SERVICE: &str = "tearleads.core.v1.DocumentKeyingService";
const HASH: &str = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";
const RECORD: &str = "11111111-1111-4111-8111-111111111111";
const SUITE: &str = "aes-256-gcm-hkdf-sha256-record-key";

fn key() -> Vec<u8> {
    vec![11_u8; 2592]
}

/// A header of a document, signed with `signature` if it is given one.
fn header(signature: Option<&str>) -> String {
    header_of("document", signature)
}

/// A header of an object of `kind`.
fn header_of(kind: &str, signature: Option<&str>) -> String {
    let domain = format!(
        r#"{{"version":1,"organizationId":"organization-1","objectKind":"{kind}","objectId":"document-1","contentKeyEpoch":1,"encryptionSuite":"{SUITE}","contentRecordId":"{RECORD}"}}"#
    );
    let hashed: ContentRecordNonceDomainHashResponse = rpc_call(
        &format!("{SERVICE}/ContentRecordNonceDomainHash"),
        &ContentRecordNonceDomainHashRequest {
            domain: Some(artifact(&domain)),
        },
    )
    .unwrap();
    let Some(content_record_nonce_domain_hash_response::Outcome::Digest(nonce)) = hashed.outcome
    else {
        panic!("the nonce domain was refused");
    };
    let signature = signature
        .map(|signature| format!(r#","signature":"{signature}""#))
        .unwrap_or_default();
    format!(
        r#"{{"version":1,"dependencyManifestHashes":["{HASH}"],"organizationId":"organization-1","objectKind":"{kind}","objectId":"document-1","accessManifestHash":"{HASH}","contentKeyEpoch":1,"targetHash":"{HASH}","encryptionSuite":"{SUITE}","contentRecordId":"{RECORD}","nonceDomainHash":"{}","metadataHash":"{HASH}","ciphertextHash":"{HASH}","writerUserId":"alice","writerDeviceId":"device-1","writerKeyFingerprint":"{}","signedAt":"2026-04-25T12:00:00.000Z"{signature}}}"#,
        encode_lower_hex(&nonce),
        encode_lower_hex(&sha256_bytes(&key()))
    )
}

fn canonical_signature() -> String {
    format!("{}AA==", "A".repeat(6168))
}

fn read(header: &str, signed: bool) -> ReadWriteHeaderResponse {
    rpc_call(
        &format!("{SERVICE}/ReadWriteHeader"),
        &ReadWriteHeaderRequest {
            header: Some(artifact(header)),
            signed,
        },
    )
    .unwrap()
}

fn verify(header: &str, evidence: &str) -> Result<VerifyWriteHeaderResponse, ErrorResponse> {
    rpc_call(
        &format!("{SERVICE}/VerifyWriteHeader"),
        &VerifyWriteHeaderRequest {
            header: Some(artifact(header)),
            writer_public_key: key(),
            evidence: Some(artifact(evidence)),
            paths: None,
            path_hashes: None,
        },
    )
}

#[test]
fn a_header_is_read_to_be_signed_or_as_it_was_signed() {
    use read_write_header_response::Outcome;
    let Some(Outcome::Value(unsigned)) = read(&header(None), false).outcome else {
        panic!("the unsigned header was refused");
    };
    let frame = String::from_utf8(unsigned.signing_bytes).unwrap();
    assert!(frame.starts_with(r#"{"domain":"tearleads.keying.write-header-signing","payload":{"#));
    assert!(frame.contains(&unsigned.header));
    assert_eq!(unsigned.header_hash.len(), 0);

    let signed = header(Some("c2lnbmF0dXJl"));
    let Some(Outcome::Value(hashed)) = read(&signed, true).outcome else {
        panic!("the signed header was refused");
    };
    assert_eq!(hashed.header_hash.len(), 32);
    assert_eq!(hashed.signing_bytes.len(), 0);
    assert!(hashed.header.contains(r#""signature":"c2lnbmF0dXJl""#));

    // Each is refused as the other.
    for (header, signed) in [(signed, false), (header(None), true)] {
        let Some(Outcome::Refusal(refusal)) = read(&header, signed).outcome else {
            panic!("a header was read as what it is not");
        };
        assert_eq!(
            refusal.code,
            i32::from(KeyingVerificationCode::InvalidShape)
        );
    }
}

#[test]
fn a_header_is_answered_beside_its_signature_or_refused_alone() {
    use verify_write_header_response::Outcome;
    let signed = header(Some(&canonical_signature()));
    let accepted = verify(&signed, "{}").unwrap();
    assert_eq!(accepted.obligations.len(), 1);
    assert_eq!(accepted.obligations[0].public_key, key());
    let Some(Outcome::Value(value)) = accepted.outcome else {
        panic!("the header was refused");
    };
    assert_eq!(value.header_hash.len(), 32);

    // Everything else is checked before the signature: a refusal names none.
    let refused = verify(&signed, r#"{"expectedTargetHash":"x"}"#).unwrap();
    assert_eq!(refused.obligations.len(), 0);
    let Some(Outcome::Refusal(refusal)) = refused.outcome else {
        panic!("another target was accepted");
    };
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::HashMismatch,
        "write header target hash does not match expected hash",
    );
    let short = verify(&header(Some("c2ln")), "{}").unwrap();
    assert_eq!(short.obligations.len(), 0);
    assert!(matches!(short.outcome, Some(Outcome::Refusal(_))));
}

#[test]
fn blob_targets_that_do_not_count_their_bindings_authorize_nothing() {
    use verify_write_header_response::Outcome;
    let blob = header_of("blob", Some(&canonical_signature()));
    let targets = |bindings: &str| {
        format!(
            r#"{{"blobAuthorization":{{"blobKekTargets":{{"blobId":"document-1","organizationId":"organization-1","blobAccessManifestHash":"{HASH}","blobKeyTargetHash":"{HASH}"{bindings},"targets":[{{"containerId":"container-1","containerManifestHash":"{HASH}"}}]}}}}}}"#
        )
    };
    let refusal_of = |bindings: &str| {
        let answer = verify(&blob, &targets(bindings)).unwrap();
        assert_eq!(answer.obligations.len(), 0, "{bindings}");
        let Some(Outcome::Refusal(refusal)) = answer.outcome else {
            panic!("blob targets with bindings {bindings:?} were accepted");
        };
        refusal.message
    };
    for bindings in [
        "",
        r#","activeBindings":null"#,
        r#","activeBindings":"1""#,
        r#","activeBindings":-1"#,
        r#","activeBindings":0.5"#,
    ] {
        assert_eq!(
            refusal_of(bindings),
            "write header evidence does not count its active bindings"
        );
    }
    assert_eq!(
        refusal_of(r#","activeBindings":0"#),
        "verified blob KEK targets do not cover an active attachment binding"
    );
    // With a binding counted, the verifier goes on to the paths, of which
    // these targets have none.
    assert_eq!(
        refusal_of(r#","activeBindings":1"#),
        "write header does not cite its complete authorizing container paths"
    );
}

#[test]
fn a_header_verification_is_bounded() {
    let padding = "x".repeat(MAX_KEYING_ARTIFACT_JSON_BYTES - 64);
    let long = |key: &str| artifact(&format!(r#"{{"{key}":"{padding}"}}"#));
    let request = |path_hashes| VerifyWriteHeaderRequest {
        header: Some(long("header")),
        writer_public_key: key(),
        evidence: Some(long("evidence")),
        paths: Some(long("paths")),
        path_hashes,
    };
    let call = |request: &VerifyWriteHeaderRequest| {
        rpc_call::<_, VerifyWriteHeaderResponse>(&format!("{SERVICE}/VerifyWriteHeader"), request)
    };
    // Three artifacts at their bound cross; the reader then refuses the
    // header. A fourth is more than a verification carries.
    assert!(call(&request(None)).is_ok());
    assert_malformed(
        &call(&request(Some(long("hashes")))).unwrap_err(),
        "document access verification is larger than a keying request carries",
    );
}
