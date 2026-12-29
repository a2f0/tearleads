use tearleads_proto::v1::{
    CommittedDocumentPeer, ContentRecordNonceDomainHashRequest,
    ContentRecordNonceDomainHashResponse, DocumentPeerCounter, DocumentPeerFrontier,
    DocumentPeerOwner, DocumentPeerVerdictKind, DocumentUpdatePeers, JsValueKind,
    JudgeDocumentPeerSpansRequest, JudgeDocumentPeerSpansResponse, KeyingVerificationCode,
    content_record_nonce_domain_hash_response::Outcome,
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

const PEER_SPANS_METHOD: &str = "tearleads.core.v1.DocumentKeyingService/JudgeDocumentPeerSpans";
const DEVICE_A_ID: &str = "11111111-2222-4333-8444-555555555555";
const DEVICE_B_ID: &str = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const STATE_HASH: &str = "1111111111111111111111111111111111111111111111111111111111111111";

fn call_peer_spans(
    request: &JudgeDocumentPeerSpansRequest,
) -> Result<JudgeDocumentPeerSpansResponse, tearleads_proto::v1::ErrorResponse> {
    rpc_call(PEER_SPANS_METHOD, request)
}

fn span_request(
    committed_peers: Vec<CommittedDocumentPeer>,
    peer_id: &str,
    end_counter: u64,
    writer_device_name: String,
    writer_key_fingerprint: &str,
    claim_as_user_recovery: bool,
) -> JudgeDocumentPeerSpansRequest {
    JudgeDocumentPeerSpansRequest {
        committed_peers,
        updates: vec![DocumentUpdatePeers {
            dependencies: vec![],
            spans: vec![DocumentPeerCounter {
                peer_id: peer_id.to_owned(),
                end_counter,
            }],
        }],
        writer_user_id: "user-1".to_owned(),
        writer_device_name,
        writer_key_fingerprint: writer_key_fingerprint.to_owned(),
        claim_as_user_recovery,
    }
}

#[test]
fn judge_document_peer_spans_rpc_enforces_per_device_ownership() {
    let dev_a = format!("device:{DEVICE_A_ID}:{STATE_HASH}");
    let dev_b = format!("device:{DEVICE_B_ID}:{STATE_HASH}");
    let accepted =
        call_peer_spans(&span_request(vec![], "42", 3, dev_a.clone(), "fp-a", false)).unwrap();
    assert_eq!(accepted.kind, DocumentPeerVerdictKind::Accepted as i32);
    assert_eq!(accepted.claimed_peer_ids, vec!["42".to_owned()]);
    assert_eq!(
        accepted.writer_owner,
        Some(DocumentPeerOwner {
            user_id: "user-1".to_owned(),
            device_id: DEVICE_A_ID.to_owned(),
            key_fingerprint: "fp-a".to_owned(),
        })
    );

    let sibling_refused = call_peer_spans(&span_request(
        vec![CommittedDocumentPeer {
            peer_id: "42".to_owned(),
            committed_end_counter: 3,
            owner: accepted.writer_owner,
        }],
        "42",
        4,
        dev_b,
        "fp-b",
        true,
    ))
    .unwrap();
    assert_eq!(
        sibling_refused.kind,
        DocumentPeerVerdictKind::PeerOwned as i32
    );
    assert_eq!(
        sibling_refused.peer_frontiers,
        vec![DocumentPeerFrontier {
            peer_id: "42".to_owned(),
            committed_end_counter: 3,
        }]
    );

    let recovery_claim =
        call_peer_spans(&span_request(vec![], "99", 4, dev_a, "fp-a", true)).unwrap();
    assert_eq!(
        recovery_claim.kind,
        DocumentPeerVerdictKind::Accepted as i32
    );
    assert_eq!(
        recovery_claim.writer_owner,
        Some(DocumentPeerOwner {
            user_id: "user-1".to_owned(),
            device_id: "user-recovery".to_owned(),
            key_fingerprint: "user-recovery".to_owned(),
        })
    );

    let empty_writer = call_peer_spans(&JudgeDocumentPeerSpansRequest {
        committed_peers: vec![],
        updates: vec![],
        writer_user_id: String::new(),
        writer_device_name: "root".to_owned(),
        writer_key_fingerprint: "fp-a".to_owned(),
        claim_as_user_recovery: false,
    })
    .unwrap_err();
    assert_malformed(&empty_writer, "writer_user_id must not be empty");
}
