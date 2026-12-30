//! `DocumentKeyingService` peer-span ownership judgement RPC handler.

use tearleads_proto::v1::{
    CommittedDocumentPeer as ProtoCommittedDocumentPeer,
    DocumentPeerCounter as ProtoDocumentPeerCounter,
    DocumentPeerFrontier as ProtoDocumentPeerFrontier, DocumentPeerOwner as ProtoDocumentPeerOwner,
    DocumentPeerVerdictKind, DocumentUpdatePeers as ProtoDocumentUpdatePeers,
    JudgeDocumentPeerSpansRequest, JudgeDocumentPeerSpansResponse,
};

use crate::CoreError;
use crate::keying::document::{
    CommittedDocumentPeer, DocumentPeerCounter, DocumentPeerOwner, DocumentPeerVerdictOutcome,
    DocumentUpdatePeers, judge_document_peer_spans,
};

fn owner_from_proto(owner: &ProtoDocumentPeerOwner) -> DocumentPeerOwner {
    DocumentPeerOwner {
        user_id: owner.user_id.clone(),
        device_id: owner.device_id.clone(),
        key_fingerprint: owner.key_fingerprint.clone(),
    }
}

fn owner_to_proto(owner: DocumentPeerOwner) -> ProtoDocumentPeerOwner {
    ProtoDocumentPeerOwner {
        user_id: owner.user_id,
        device_id: owner.device_id,
        key_fingerprint: owner.key_fingerprint,
    }
}

fn committed_from_proto(peer: &ProtoCommittedDocumentPeer) -> CommittedDocumentPeer {
    CommittedDocumentPeer {
        peer_id: peer.peer_id.clone(),
        committed_end_counter: peer.committed_end_counter,
        owner: peer.owner.as_ref().map(owner_from_proto),
    }
}

fn counter_from_proto(counter: &ProtoDocumentPeerCounter) -> DocumentPeerCounter {
    DocumentPeerCounter {
        peer_id: counter.peer_id.clone(),
        end_counter: counter.end_counter,
    }
}

fn update_from_proto(update: &ProtoDocumentUpdatePeers) -> DocumentUpdatePeers {
    DocumentUpdatePeers {
        dependencies: update.dependencies.iter().map(counter_from_proto).collect(),
        spans: update.spans.iter().map(counter_from_proto).collect(),
    }
}

fn frontiers_to_proto(
    frontiers: Vec<crate::keying::document::DocumentPeerFrontier>,
) -> Vec<ProtoDocumentPeerFrontier> {
    frontiers
        .into_iter()
        .map(|frontier| ProtoDocumentPeerFrontier {
            peer_id: frontier.peer_id,
            committed_end_counter: frontier.committed_end_counter,
        })
        .collect()
}

pub(super) fn judge(
    request: &JudgeDocumentPeerSpansRequest,
) -> Result<JudgeDocumentPeerSpansResponse, CoreError> {
    let committed_peers: Vec<CommittedDocumentPeer> = request
        .committed_peers
        .iter()
        .map(committed_from_proto)
        .collect();
    let updates: Vec<DocumentUpdatePeers> = request.updates.iter().map(update_from_proto).collect();

    let verdict = judge_document_peer_spans(
        &committed_peers,
        &updates,
        &request.writer_user_id,
        &request.writer_device_name,
        &request.writer_key_fingerprint,
        request.claim_as_user_recovery,
    )?;

    let (kind, claimed_peer_ids, peer_frontiers) = match verdict.outcome {
        DocumentPeerVerdictOutcome::Accepted { claimed_peer_ids } => {
            (DocumentPeerVerdictKind::Accepted, claimed_peer_ids, vec![])
        }
        DocumentPeerVerdictOutcome::PeerOwned { peer_frontiers } => (
            DocumentPeerVerdictKind::PeerOwned,
            vec![],
            frontiers_to_proto(peer_frontiers),
        ),
        DocumentPeerVerdictOutcome::DependencyUncommitted { peer_frontiers } => (
            DocumentPeerVerdictKind::DependencyUncommitted,
            vec![],
            frontiers_to_proto(peer_frontiers),
        ),
    };

    Ok(JudgeDocumentPeerSpansResponse {
        kind: kind as i32,
        writer_owner: Some(owner_to_proto(verdict.writer_owner)),
        claimed_peer_ids,
        peer_frontiers,
    })
}
