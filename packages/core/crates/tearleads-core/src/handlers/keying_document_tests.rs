use tearleads_proto::v1::{
    CommittedDocumentPeer, DocumentPeerCounter, DocumentPeerFrontier, DocumentPeerOwner,
    DocumentPeerVerdictKind, DocumentUpdatePeers, ErrorResponse, JudgeDocumentPeerSpansRequest,
    JudgeDocumentPeerSpansResponse,
};

use crate::handlers::testing::{assert_malformed, rpc_call};

const PEER_SPANS_METHOD: &str = "tearleads.core.v1.DocumentKeyingService/JudgeDocumentPeerSpans";
const DEVICE_A_ID: &str = "11111111-2222-4333-8444-555555555555";
const DEVICE_B_ID: &str = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const STATE_HASH: &str = "1111111111111111111111111111111111111111111111111111111111111111";

fn call_peer_spans(
    request: &JudgeDocumentPeerSpansRequest,
) -> Result<JudgeDocumentPeerSpansResponse, ErrorResponse> {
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
